import { z } from "zod";

const noControls = (value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const text = z.string().min(1).max(128).refine(noControls);
export const maxOperationParameters = 100;
export const maxOperationSummary = 240;
export const maxOperationTags = 8;
export const maxOperationTagLength = 64;
export const collectionOperation = z.strictObject({
  method: z.string().max(32).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/),
  path: z.string().max(1024).refine((value) => value.startsWith("/") && noControls(value)),
  summary: z.string().min(1).max(maxOperationSummary).refine(noControls).optional(),
  tags: z.array(z.string().min(1).max(maxOperationTagLength).refine(noControls)).max(maxOperationTags).optional(),
  parameters: z.array(z.strictObject({
    name: text, in: z.enum(["path", "query", "header", "cookie", "querystring", "body", "formData"]), required: z.boolean(),
  })).max(maxOperationParameters),
  body: z.strictObject({ required: z.boolean(), contentTypes: z.array(text).max(32) }).nullable(),
});