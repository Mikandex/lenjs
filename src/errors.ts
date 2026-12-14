export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers: HeadersInit = {},
  ) {
    super(message);
    this.name = 'HttpError';
    if (!Number.isInteger(status) || status < 400 || status > 599)
      throw new RangeError('HttpError status must be 400–599');
  }
}
export function json(value: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() : item,
    ),
    { status, headers: { 'content-type': 'application/json' } },
  );
}
