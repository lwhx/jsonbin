"""
JSONBin 官方 Python SDK（基于 Cloudflare Workers + R2）。
"""

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import math
import re
from typing import Any, Dict, List, Optional, Union
import urllib.error
import urllib.parse
import urllib.request


_UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)

JsonSchema = Union[bool, Dict[str, Any]]


def _quote_segment(value: Union[str, int]) -> str:
    """对单个 URL 路径段进行严格百分号编码，防止路径遍历与注入。"""
    return urllib.parse.quote(str(value), safe="")


class JsonBinError(Exception):
    def __init__(self, message: str, status_code: int, data: Any = None):
        super().__init__(message)
        self.status_code = status_code
        self.data = data


class AuthenticationError(JsonBinError):
    def __init__(self, message: str = "Unauthorized", data: Any = None):
        super().__init__(message, 401, data)


class PermissionDeniedError(JsonBinError):
    def __init__(self, message: str = "Permission Denied", data: Any = None):
        super().__init__(message, 403, data)


class NotFoundError(JsonBinError):
    def __init__(self, message: str = "Resource Not Found", data: Any = None):
        super().__init__(message, 404, data)


class ConflictError(JsonBinError):
    def __init__(self, message: str = "Conflict", data: Any = None):
        super().__init__(message, 409, data)


class EtagConflictError(ConflictError):
    def __init__(self, message: str = "ETag Conflict", data: Any = None):
        super().__init__(message, data)
        self.status_code = 412


class ValidationError(JsonBinError):
    def __init__(self, message: str = "Validation Error", data: Any = None):
        super().__init__(message, 422, data)


class LockedError(JsonBinError):
    def __init__(self, message: str = "Resource Locked", data: Any = None):
        super().__init__(message, 423, data)


class PreconditionRequiredError(JsonBinError):
    def __init__(self, message: str = "Precondition (If-Match) Required", data: Any = None):
        super().__init__(message, 428, data)


class RateLimitError(JsonBinError):
    def __init__(self, message: str = "Rate Limit Exceeded", retry_after: int = 60, data: Any = None):
        super().__init__(message, 429, data)
        self.retry_after = retry_after


class ServerError(JsonBinError):
    def __init__(self, message: str = "Server Error", status_code: int = 500, data: Any = None):
        super().__init__(message, status_code, data)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """显式拒绝所有 3xx 重定向，避免自动跟随重定向泄露 Authorization 凭据。"""

    def _reject(self, req, fp, code, msg, headers):
        if fp is not None:
            try:
                fp.close()
            except OSError:
                pass
        raise JsonBinError(f"HTTP redirect ({code}) is not allowed", code)

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._reject(req, fp, code, msg, headers)

    http_error_301 = _reject
    http_error_302 = _reject
    http_error_303 = _reject
    http_error_307 = _reject
    http_error_308 = _reject


def _build_safe_opener() -> urllib.request.OpenerDirector:
    """构建仅支持 HTTP/HTTPS 且禁止重定向的 Opener，彻底禁用 file:// 等危险协议。"""
    opener = urllib.request.OpenerDirector()
    opener.add_handler(urllib.request.HTTPHandler())
    if hasattr(urllib.request, "HTTPSHandler"):
        opener.add_handler(urllib.request.HTTPSHandler())
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    opener.add_handler(_NoRedirectHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    return opener


# 区分“调用方显式传入 JSON null 作为请求体”与“不发送请求体”：根级 null 合并补丁必须透传。
_UNSET = object()


def _parse_retry_after(raw: Optional[str], fallback: int = 60) -> int:
    """解析 Retry-After 响应头（支持非负秒数与 HTTP-date），非法值回退默认值。"""
    if raw is None:
        return fallback
    trimmed = str(raw).strip()
    if not trimmed:
        return fallback
    try:
        seconds = float(trimmed)
        if math.isfinite(seconds) and seconds >= 0:
            return int(math.ceil(seconds))
    except (ValueError, TypeError, OverflowError):
        pass
    try:
        dt = parsedate_to_datetime(trimmed)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return max(0, int(math.ceil(delta)))
    except (ValueError, TypeError, OverflowError):
        return fallback


def _map_http_error(status: int, body: Any, headers: Any) -> JsonBinError:
    if isinstance(body, dict):
        msg = body.get("error") or body.get("message") or f"HTTP {status}"
    else:
        msg = str(body) if body else f"HTTP {status}"

    if status == 401:
        return AuthenticationError(msg, body)
    elif status == 403:
        return PermissionDeniedError(msg, body)
    elif status == 404:
        return NotFoundError(msg, body)
    elif status == 409:
        return ConflictError(msg, body)
    elif status == 412:
        return EtagConflictError(msg, body)
    elif status == 422:
        return ValidationError(msg, body)
    elif status == 423:
        return LockedError(msg, body)
    elif status == 428:
        return PreconditionRequiredError(msg, body)
    elif status == 429:
        retry_after = _parse_retry_after(headers.get("Retry-After") if headers else None, 60)
        return RateLimitError(msg, retry_after, body)
    elif status >= 500:
        return ServerError(msg, status, body)
    return JsonBinError(msg, status, body)


class BinsResource:
    def __init__(self, client: "JsonBin"):
        self._client = client

    def list(self, tag: Optional[str] = None, favorite: Optional[bool] = None, pinned: Optional[bool] = None) -> Dict[str, Any]:
        params: Dict[str, str] = {}
        if tag:
            params["tag"] = tag
        if favorite is not None:
            params["favorite"] = str(favorite).lower()
        if pinned is not None:
            params["pinned"] = str(pinned).lower()
        qs = f"?{urllib.parse.urlencode(params)}" if params else ""
        res, _ = self._client._request(f"/bins{qs}", method="GET")
        return res

    def get_by_id(self, id: str, if_none_match: Optional[str] = None) -> Dict[str, Any]:
        headers = {"If-None-Match": if_none_match} if if_none_match else {}
        res, _ = self._client._request(f"/bins/{_quote_segment(id)}", method="GET", headers=headers)
        return res

    def get_by_slug(self, slug: str, if_none_match: Optional[str] = None) -> Dict[str, Any]:
        headers = {"If-None-Match": if_none_match} if if_none_match else {}
        res, _ = self._client._request(f"/b/{_quote_segment(slug)}", method="GET", headers=headers)
        return res

    def get(self, id_or_slug: str, if_none_match: Optional[str] = None) -> Dict[str, Any]:
        if _UUID_PATTERN.match(id_or_slug):
            return self.get_by_id(id_or_slug, if_none_match=if_none_match)
        return self.get_by_slug(id_or_slug, if_none_match=if_none_match)

    def get_published(self, id_or_slug: str, if_none_match: Optional[str] = None) -> Dict[str, Any]:
        encoded = _quote_segment(id_or_slug)
        path = f"/bins/{encoded}/published" if _UUID_PATTERN.match(id_or_slug) else f"/b/{encoded}/published"
        headers = {"If-None-Match": if_none_match} if if_none_match else {}
        res, _ = self._client._request(path, method="GET", headers=headers)
        return res

    def create(self, name: str, value: Any, **kwargs) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"name": name, "value": value}
        payload.update(kwargs)
        res, _ = self._client._request("/bins", method="POST", data=payload)
        return res

    def update(self, id: str, value: Any, etag: str, message: Optional[str] = None) -> Dict[str, Any]:
        headers = {"If-Match": etag}
        if message:
            headers["X-JSONBin-Message"] = urllib.parse.quote(message, safe="")
        res, _ = self._client._request(
            f"/bins/{_quote_segment(id)}",
            method="PUT",
            data={"value": value},
            headers=headers,
        )
        return res

    def merge_patch(self, id: str, patch: Any, etag: str) -> Dict[str, Any]:
        """patch=None 是合法的 RFC 7396 操作：将文档替换为 null。"""
        headers = {"If-Match": etag, "Content-Type": "application/merge-patch+json"}
        res, _ = self._client._request(f"/bins/{_quote_segment(id)}", method="PATCH", data=patch, headers=headers)
        return res

    def json_patch(self, id: str, patch: List[Dict[str, Any]], etag: str) -> Dict[str, Any]:
        headers = {"If-Match": etag, "Content-Type": "application/json-patch+json"}
        res, _ = self._client._request(f"/bins/{_quote_segment(id)}", method="PATCH", data=patch, headers=headers)
        return res

    def publish(self, id: str, etag: str, version: Optional[int] = None) -> Dict[str, Any]:
        headers = {"If-Match": etag}
        payload: Dict[str, Any] = {}
        if version is not None:
            payload["version"] = version
        res, _ = self._client._request(
            f"/bins/{_quote_segment(id)}/publish",
            method="POST",
            data=payload,
            headers=headers,
        )
        return res

    def rollback(self, id: str, etag: str, version: int) -> Dict[str, Any]:
        headers = {"If-Match": etag}
        res, _ = self._client._request(
            f"/bins/{_quote_segment(id)}/rollback",
            method="POST",
            data={"version": version},
            headers=headers,
        )
        return res

    def clone(self, id: str, etag: str) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/bins/{_quote_segment(id)}/clone",
            method="POST",
            headers={"If-Match": etag},
        )
        return res

    def delete(self, id: str, etag: Optional[str] = None) -> Dict[str, Any]:
        headers = {"If-Match": etag} if etag else {}
        res, _ = self._client._request(f"/bins/{_quote_segment(id)}", method="DELETE", headers=headers)
        return res

    def list_versions(self, id: str) -> Dict[str, Any]:
        res, _ = self._client._request(f"/bins/{_quote_segment(id)}/versions", method="GET")
        return res

    def get_version(self, id: str, version: int) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/bins/{_quote_segment(id)}/versions/{_quote_segment(version)}",
            method="GET",
        )
        return res


class CollectionsResource:
    def __init__(self, client: "JsonBin"):
        self._client = client

    def list(self) -> Dict[str, Any]:
        res, _ = self._client._request("/collections", method="GET")
        return res

    def get(self, id: str) -> Dict[str, Any]:
        res, _ = self._client._request(f"/collections/{_quote_segment(id)}", method="GET")
        return res

    def create(self, name: str, description: Optional[str] = None) -> Dict[str, Any]:
        data: Dict[str, Any] = {"name": name}
        if description is not None:
            data["description"] = description
        res, _ = self._client._request("/collections", method="POST", data=data)
        return res

    def update(self, id: str, etag: str, name: Optional[str] = None, description: Optional[str] = None) -> Dict[str, Any]:
        data: Dict[str, Any] = {}
        if name is not None:
            data["name"] = name
        if description is not None:
            data["description"] = description
        res, _ = self._client._request(
            f"/collections/{_quote_segment(id)}",
            method="PATCH",
            data=data,
            headers={"If-Match": etag},
        )
        return res

    def delete(self, id: str, etag: str) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/collections/{_quote_segment(id)}",
            method="DELETE",
            headers={"If-Match": etag},
        )
        return res


class SchemasResource:
    def __init__(self, client: "JsonBin"):
        self._client = client

    def list(self) -> Dict[str, Any]:
        res, _ = self._client._request("/schemas", method="GET")
        return res

    def get(self, id: str) -> Dict[str, Any]:
        res, _ = self._client._request(f"/schemas/{_quote_segment(id)}", method="GET")
        return res

    def create(self, name: str, schema: JsonSchema, description: Optional[str] = None) -> Dict[str, Any]:
        data: Dict[str, Any] = {"name": name, "schema": schema}
        if description is not None:
            data["description"] = description
        res, _ = self._client._request("/schemas", method="POST", data=data)
        return res

    def update(
        self,
        id: str,
        etag: str,
        name: str,
        schema: JsonSchema,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        """更新 Schema；与后端 PUT /schemas/:id 对齐，name 与 schema 为必填项且支持布尔 Schema。"""
        data: Dict[str, Any] = {"name": name, "schema": schema}
        if description is not None:
            data["description"] = description
        res, _ = self._client._request(
            f"/schemas/{_quote_segment(id)}",
            method="PUT",
            data=data,
            headers={"If-Match": etag},
        )
        return res

    def delete(self, id: str, etag: str) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/schemas/{_quote_segment(id)}",
            method="DELETE",
            headers={"If-Match": etag},
        )
        return res

    def validate(self, id: str, value: Any) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/schemas/{_quote_segment(id)}/validate",
            method="POST",
            data={"value": value},
        )
        return res


class TrashResource:
    def __init__(self, client: "JsonBin"):
        self._client = client

    def list(self) -> Dict[str, Any]:
        res, _ = self._client._request("/trash/bins", method="GET")
        return res

    def restore(self, id: str, etag: str) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/trash/bins/{_quote_segment(id)}/restore",
            method="POST",
            headers={"If-Match": etag},
        )
        return res

    def purge(self, id: str, etag: str) -> Dict[str, Any]:
        res, _ = self._client._request(
            f"/trash/bins/{_quote_segment(id)}",
            method="DELETE",
            headers={"If-Match": etag},
        )
        return res

    def purge_many(self, items: List[Dict[str, str]]) -> Dict[str, Any]:
        """仅永久清理调用方显式确认的快照，每项必须携带对应的 ETag。"""
        res, _ = self._client._request("/trash/bins/purge", method="POST", data={"items": items})
        return res


class SearchResource:
    def __init__(self, client: "JsonBin"):
        self._client = client

    def metadata(self, query: str, search_type: str = "all", limit: int = 20, cursor: Optional[str] = None) -> Dict[str, Any]:
        params = {"q": query, "type": search_type, "limit": str(limit)}
        if cursor:
            params["cursor"] = cursor
        qs = urllib.parse.urlencode(params)
        res, _ = self._client._request(f"/search?{qs}", method="GET")
        return res

    def content(self, query: str, mode: Optional[str] = None) -> Dict[str, Any]:
        params = {"q": query}
        if mode:
            params["mode"] = mode
        qs = urllib.parse.urlencode(params)
        res, _ = self._client._request(f"/search/content?{qs}", method="GET")
        return res


class JsonBin:
    def __init__(self, base_url: str, token: Optional[str] = None, timeout: float = 30.0):
        parsed = urllib.parse.urlparse(base_url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            raise ValueError("base_url must use http or https scheme with a valid host")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._opener = _build_safe_opener()
        self.bins = BinsResource(self)
        self.collections = CollectionsResource(self)
        self.schemas = SchemasResource(self)
        # API Key 管理接口仅面向管理员 Session，当前 Bearer 客户端不暴露。
        self.trash = TrashResource(self)
        self.search = SearchResource(self)

    def _request(
        self,
        path: str,
        method: str = "GET",
        data: Any = _UNSET,
        headers: Optional[Dict[str, str]] = None,
    ):
        url = f"{self.base_url}/api/v1{path if path.startswith('/') else '/' + path}"

        # 大小写不敏感地合并请求头，避免重复发送同名不同大小写的 Header。
        req_headers: Dict[str, str] = {}
        header_keys: Dict[str, str] = {}

        def _set_header(name: str, val: str) -> None:
            lowered = name.lower()
            if lowered in header_keys:
                del req_headers[header_keys[lowered]]
            req_headers[name] = val
            header_keys[lowered] = name

        _set_header("User-Agent", "jsonbin-python-sdk/3.2.0")
        if self.token:
            _set_header("Authorization", f"Bearer {self.token}")
        if headers:
            for k, v in headers.items():
                _set_header(k, v)

        body_bytes = None
        if data is not _UNSET:
            if "content-type" not in header_keys:
                _set_header("Content-Type", "application/json")
            body_bytes = json.dumps(data).encode("utf-8")

        req = urllib.request.Request(url, data=body_bytes, headers=req_headers, method=method)

        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                status = resp.status
                etag = resp.headers.get("ETag", "")
                resp_body = resp.read().decode("utf-8", errors="replace")
                try:
                    parsed = json.loads(resp_body) if resp_body else {}
                except (json.JSONDecodeError, ValueError):
                    parsed = resp_body
                if isinstance(parsed, dict) and etag and "etag" not in parsed:
                    parsed["etag"] = etag
                return parsed, status
        except JsonBinError:
            raise
        except urllib.error.HTTPError as e:
            try:
                err_body = e.read().decode("utf-8", errors="replace")
                etag_header = e.headers.get("ETag", "") if e.headers else ""
                err_headers = e.headers
                code = e.code
            finally:
                e.close()

            if code == 304:
                return {"modified": False, "etag": etag_header}, 304
            if 300 <= code < 400:
                raise JsonBinError(f"HTTP redirect ({code}) is not allowed", code) from e

            try:
                parsed_err = json.loads(err_body) if err_body else ""
            except (json.JSONDecodeError, ValueError):
                parsed_err = err_body
            raise _map_http_error(code, parsed_err, err_headers) from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise JsonBinError(str(e), 0) from e
