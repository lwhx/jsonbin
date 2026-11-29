export function downloadBytes(bytes: Uint8Array, fileName: string, contentType: string): void {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: contentType }));
  const link = document.createElement('a'); link.href = url; link.download = fileName;
  try { document.body.append(link); link.click(); }
  // 延迟释放 Object URL，避免部分浏览器或移动端尚未启动下载就被过早吊销。
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}
