import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
function safeRelative(path: string): void {
  if (
    !path ||
    path.includes('\0') ||
    isAbsolute(path) ||
    path.split(/[\\/]/).some((part) => part === '..')
  )
    throw new HttpError(400, 'Invalid file path');
}
async function inside(root: string, path: string): Promise<string> {
  safeRelative(path);
  const base = await realpath(root),
    target = await realpath(resolve(base, path));
  if (target !== base && !target.startsWith(`${base}${sep}`))
    throw new HttpError(404, 'File not found');
  return target;
}
const raster = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);
export async function fileResponse(
  root: string,
  path: string,
  options: { private?: boolean; inline?: boolean } = {},
): Promise<Response> {
  let data: Buffer, target: string;
  try {
    target = await inside(root, path);
    data = await readFile(target);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(404, 'File not found');
  }
  const extension = extname(target).toLowerCase();
  const type =
    raster.get(extension) ??
    (extension === '.pdf' ? 'application/pdf' : 'application/octet-stream');
  return new Response(new Uint8Array(data), {
    headers: {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'content-disposition': `${options.inline && raster.has(extension) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(target))}`,
      'cache-control': options.private ? 'no-store' : 'public, max-age=300',
    },
  });
}
export class UploadFile {
  constructor(private readonly file: File) {}
  get filename() {
    return this.file.name;
  }
  get contentType() {
    return this.file.type;
  }
  get size() {
    return this.file.size;
  }
  async read(): Promise<Uint8Array> {
    return new Uint8Array(await this.file.arrayBuffer());
  }
  async save(
    directory = 'uploads',
    options: {
      root?: string;
      private?: boolean;
      maxSize?: number;
      image?: boolean;
    } = {},
  ): Promise<string> {
    if (this.size > (options.maxSize ?? 10 * 1024 * 1024))
      throw new HttpError(413, 'Uploaded file is too large');
    safeRelative(directory);
    const data = await this.read();
    let extension = extname(basename(this.filename))
      .toLowerCase()
      .replace(/[^.a-z0-9]/g, '')
      .slice(0, 12);
    if (options.image) {
      const signature = Buffer.from(data);
      if (
        signature
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      )
        extension = '.png';
      else if (
        signature[0] === 255 &&
        signature[1] === 216 &&
        signature[2] === 255
      )
        extension = '.jpg';
      else if (
        ['GIF87a', 'GIF89a'].includes(signature.subarray(0, 6).toString())
      )
        extension = '.gif';
      else if (
        signature.subarray(0, 4).toString() === 'RIFF' &&
        signature.subarray(8, 12).toString() === 'WEBP'
      )
        extension = '.webp';
      else throw new HttpError(422, 'Unsupported image signature');
    }
    const root = resolve(
      options.root ?? (options.private ? 'private_media' : 'media'),
    );
    await mkdir(root, { recursive: true, mode: 0o700 });
    const base = await realpath(root);
    const targetDirectory = resolve(base, directory);
    if (
      !targetDirectory.startsWith(`${base}${sep}`) &&
      targetDirectory !== base
    )
      throw new HttpError(400, 'Invalid upload path');
    // Resolve every existing parent before creating a directory to reject symlink escapes.
    let current = base;
    for (const part of relative(base, targetDirectory)
      .split(sep)
      .filter(Boolean)) {
      current = resolve(current, part);
      await mkdir(current, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const actual = await realpath(current);
      if (actual !== base && !actual.startsWith(`${base}${sep}`))
        throw new HttpError(400, 'Invalid upload path');
    }
    const name = `${randomUUID()}${extension}`;
    const handle = await open(resolve(targetDirectory, name), 'wx', 0o600);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    return relative(base, resolve(targetDirectory, name)).split(sep).join('/');
  }
  saveImage(
    directory = 'images',
    options: { root?: string; private?: boolean; maxSize?: number } = {},
  ) {
    return this.save(directory, { ...options, image: true });
  }
}
export interface CookieOptions {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}
export function setCookie(
  response: Response,
  name: string,
  value: string,
  options: CookieOptions = {},
): Response {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name))
    throw new Error('Invalid cookie name');
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? '/'}`,
  ];
  for (const value of [options.path, options.domain])
    if (value && /[\r\n;]/.test(value))
      throw new Error('Invalid cookie attribute');
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.maxAge !== undefined) {
    if (!Number.isSafeInteger(options.maxAge))
      throw new Error('Invalid cookie age');
    parts.push(`Max-Age=${options.maxAge}`);
  }
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.secure ?? true) parts.push('Secure');
  if (options.httpOnly ?? true) parts.push('HttpOnly');
  if (options.sameSite === 'None' && options.secure === false)
    throw new Error('SameSite=None requires Secure');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  response.headers.append('set-cookie', parts.join('; '));
  return response;
}
export function deleteCookie(
  response: Response,
  name: string,
  options: CookieOptions = {},
): Response {
  return setCookie(response, name, '', {
    ...options,
    maxAge: 0,
    expires: new Date(0),
  });
}
export function parseCookies(header: string | null): Record<string, string> {
  return Object.fromEntries(
    (header ?? '').split(';').flatMap((part) => {
      const index = part.indexOf('=');
      if (index < 1) return [];
      const name = part.slice(0, index).trim(),
        raw = part.slice(index + 1).trim();
      let value = raw;
      try {
        value = decodeURIComponent(raw);
      } catch {
        /* preserve a malformed cookie as raw text */
      }
      return [[name, value]];
    }),
  );
}
