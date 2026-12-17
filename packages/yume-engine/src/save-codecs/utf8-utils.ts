export function sliceUtf8Safe(buf: Buffer, maxLen: number, isTruncated = false): Buffer {
  if (maxLen <= 0) return buf.subarray(0, 0);
  const truncated = buf.length > maxLen || isTruncated;
  const limit = Math.min(buf.length, maxLen);
  if (!truncated || limit === 0) return buf.subarray(0, limit);
  let leadIdx = limit - 1;
  let contCount = 0;
  while (leadIdx > 0 && contCount < 3 && (buf[leadIdx] & 0xc0) === 0x80) {
    leadIdx -= 1;
    contCount += 1;
  }
  const lead = buf[leadIdx];
  let seqLen = 1;
  if (lead >= 0xc2 && lead <= 0xdf) seqLen = 2;
  else if (lead >= 0xe0 && lead <= 0xef) seqLen = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) seqLen = 4;
  if (seqLen > 1 && leadIdx + seqLen > limit) {
    return buf.subarray(0, leadIdx);
  }
  return buf.subarray(0, limit);
}
