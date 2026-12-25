/**
 * Finds out what a file really is from its first bytes. The type the client declares and the file name are
 * never trusted: anyone can call a script `photo.jpg` or send `Content-Type: image/jpeg` with anything inside.
 * Only JPEG, PNG and WebP are accepted for documents.
 */
export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

export const IMAGE_EXTENSIONS: Readonly<Record<AllowedImageType, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** Accepted MIME types for KYC and vehicle documents (images plus PDF). */
export const ALLOWED_DOCUMENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;
export type AllowedDocumentType = (typeof ALLOWED_DOCUMENT_TYPES)[number];

export const DOCUMENT_EXTENSIONS: Readonly<Record<AllowedDocumentType, string>> = {
  ...IMAGE_EXTENSIONS,
  'application/pdf': 'pdf',
};

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  bytes.length >= offset + signature.length &&
  signature.every((byte, i) => bytes[offset + i] === byte);

/** The image type of `bytes`, or null when it is not a JPEG, PNG or WebP. */
export function detectImageType(bytes: Uint8Array): AllowedImageType | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, PNG)) return 'image/png';
  // WebP: "RIFF", four size bytes, then "WEBP".
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'image/webp';
  }
  return null;
}

/** The document type of `bytes` (JPEG, PNG, WebP or PDF), or null otherwise. */
export function detectDocumentType(bytes: Uint8Array): AllowedDocumentType | null {
  const image = detectImageType(bytes);
  if (image) return image;
  if (startsWith(bytes, PDF)) return 'application/pdf';
  return null;
}
