export const maxResponseHeaderNames = 256;
export const maxResponseHeaderNameLength = 256;
export const responseHeaderNamePattern = /^[!#$%&'+.^_`|~0-9a-z-]+$/;
export const protectedResponseHeaders = new Set(["set-cookie"]);