export const EGRESS_ERROR_CODES = [
  "invalid_url",
  "address_refused",
  "no_address",
  "connection_failed",
  "redirect_refused",
  "encoding_refused",
  "response_too_large",
  "timeout",
] as const;
export type EgressErrorCode = (typeof EGRESS_ERROR_CODES)[number];

/** Names the host at most: never a path, header or body. */
export class EgressError extends Error {
  override readonly name = "EgressError";
  readonly code: EgressErrorCode;
  /** False when no byte of the request left, so a retry cannot repeat it. */
  readonly sent: boolean;

  constructor(
    code: EgressErrorCode,
    message: string,
    details: { readonly sent: boolean; readonly cause?: unknown },
  ) {
    super(message, { cause: details.cause });
    this.code = code;
    this.sent = details.sent;
  }
}
