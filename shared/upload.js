export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
// Allow multipart headers and permission fields in addition to the file.
export const MAX_UPLOAD_BODY = MAX_UPLOAD_BYTES + 64 * 1024;
export const UPLOAD_SIZE_MESSAGE = `单个附件不得超过 ${MAX_UPLOAD_MB} MB`;
