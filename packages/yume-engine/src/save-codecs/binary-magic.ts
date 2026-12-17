const DOTNET_BINARY_FORMATTER_MAGIC = Buffer.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff,
]);

export function isDotNetBinaryFormatterMagic(headerBytes: Buffer): boolean {
  return (
    Buffer.isBuffer(headerBytes) &&
    headerBytes.length >= DOTNET_BINARY_FORMATTER_MAGIC.length &&
    headerBytes
      .subarray(0, DOTNET_BINARY_FORMATTER_MAGIC.length)
      .equals(DOTNET_BINARY_FORMATTER_MAGIC)
  );
}

const NON_ES3_BINARY_MAGICS: readonly Buffer[] = [
  // SQLite 3 database header
  Buffer.from('SQLite format 3', 'ascii'),
  // Unity AssetBundle containers
  Buffer.from('UnityFS', 'ascii'),
  Buffer.from('UnityWeb', 'ascii'),
  Buffer.from('UnityRaw', 'ascii'),
  // ZIP archive
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  // RPG Maker RGSSAD archive
  Buffer.from('RGSSAD\x00', 'ascii'),
  // Unreal Engine GVAS save
  Buffer.from('GVAS', 'ascii'),
];

// Ruby Marshal 4.8 root object type tag bytes following `04 08` header
const RUBY_MARSHAL_TYPE_TAGS = new Set([
  0x30, 0x54, 0x46, 0x69, 0x65, 0x43, 0x6f, 0x64, 0x75, 0x55, 0x66, 0x6c,
  0x22, 0x2f, 0x5b, 0x7b, 0x7d, 0x53, 0x4d, 0x63, 0x6d, 0x3a, 0x3b, 0x49, 0x40,
]);

/**
 * Returns true when `headerBytes` begins with a known non-ES3 binary format magic.
 * Used internally to prevent `.dat` / extensionless Unity saves from colliding with
 * BinaryFormatter, SQLite, AssetBundle, ZIP, RGSSAD, Ruby Marshal, Flash LSO, or GVAS files.
 */
export function isNonEs3BinaryMagic(headerBytes: Buffer): boolean {
  if (!Buffer.isBuffer(headerBytes) || headerBytes.length < 3) {
    return false;
  }

  if (isDotNetBinaryFormatterMagic(headerBytes)) {
    return true;
  }

  // Ruby Marshal 4.8 (`04 08` + valid root type tag)
  if (
    headerBytes[0] === 0x04 &&
    headerBytes[1] === 0x08 &&
    RUBY_MARSHAL_TYPE_TAGS.has(headerBytes[2])
  ) {
    return true;
  }

  // Adobe Flash Local Shared Object (`00 bf` + uint32 length + `TCSO` at offset 6)
  if (
    headerBytes.length >= 10 &&
    headerBytes[0] === 0x00 &&
    headerBytes[1] === 0xbf &&
    headerBytes[6] === 0x54 &&
    headerBytes[7] === 0x43 &&
    headerBytes[8] === 0x53 &&
    headerBytes[9] === 0x4f
  ) {
    return true;
  }

  for (const magic of NON_ES3_BINARY_MAGICS) {
    if (
      headerBytes.length >= magic.length &&
      headerBytes.subarray(0, magic.length).equals(magic)
    ) {
      return true;
    }
  }

  return false;
}
