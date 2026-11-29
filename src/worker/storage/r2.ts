export function requireDataBucket(env: Env): R2Bucket {
  if (!env.DATA) {
    throw new Error("R2 binding DATA is not configured");
  }

  return env.DATA;
}

export async function getJson<T>(bucket: R2Bucket, key: string) {
  const object = await bucket.get(key);
  if (!object) return null;

  return {
    value: (await object.json()) as T,
    etag: object.httpEtag,
    uploaded: object.uploaded,
  };
}

export async function putJson(
  bucket: R2Bucket,
  key: string,
  value: unknown,
  options?: R2PutOptions,
) {
  return bucket.put(key, JSON.stringify(value, null, 2), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
    },
    ...options,
  });
}

const LIST_READ_CONCURRENCY = 16;

export async function listJsonObjects<T>(bucket: R2Bucket, prefix: string) {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const metaObjects = page.objects.filter(object => object.key.endsWith("/meta.json"));
    // 有界并发读取 R2 元数据对象，避免单页 1000 个并发 Promise 瞬时撑爆连接/内存
    for (let i = 0; i < metaObjects.length; i += LIST_READ_CONCURRENCY) {
      const records = await Promise.all(
        metaObjects.slice(i, i + LIST_READ_CONCURRENCY).map(object => getJson<T>(bucket, object.key)),
      );
      for (const record of records) if (record) items.push(record.value);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return items;
}
