const NON_ES3_BINARY_MAGICS: readonly Buffer[] = [
  // .NET BinaryFormatter serialization header
  Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]),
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
  // Ruby Marshal 4.8 stream
  Buffer.from([0x04, 0x08]),
  // Adobe Flash Local Shared Object
  Buffer.from([0x00, 0xbf]),
  // Unreal Engine GVAS save
  Buffer.from('GVAS', 'ascii'),
];

/**
 * Returns true when `headerBytes` begins with a known non-ES3 binary format magic.
 * Used internally to prevent `.dat` / extensionless Unity saves from colliding with
 * BinaryFormatter, SQLite, AssetBundle, ZIP, RGSSAD, Ruby Marshal, Flash LSO, or GVAS files.
 */
export function isNonEs3BinaryMagic(headerBytes: Buffer): boolean {
  if (!Buffer.isBuffer(headerBytes) || headerBytes.length < 2) {
    return false;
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
