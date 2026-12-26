/**
 * Atomic file writes for the D4 stores.
 *
 * Both the settings file and the encrypted credential blob are written the same
 * way: a complete temporary file in the same directory, then a rename over the
 * target. A reader (including a crash mid-write) sees either the old complete
 * file or the new complete file, never a half-written one. The filesystem is
 * injected, so the failure paths are tested rather than awaited.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FileIo {
  /** Text file contents, or undefined when the file does not exist. */
  readText(file: string): Promise<string | undefined>;
  /** Raw bytes, or undefined when the file does not exist. */
  readBytes(file: string): Promise<Buffer | undefined>;
  writeBytes(file: string, data: Buffer): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(directory: string): Promise<void>;
  remove(file: string): Promise<void>;
}

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';

export const nodeFileIo: FileIo = {
  async readText(file) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  },
  async readBytes(file) {
    try {
      return await readFile(file);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  },
  async writeBytes(file, data) {
    await writeFile(file, data);
  },
  async rename(from, to) {
    await rename(from, to);
  },
  async mkdir(directory) {
    await mkdir(directory, { recursive: true });
  },
  async remove(file) {
    await rm(file, { force: true });
  },
};

/** Temporary sibling name; callers serialize writes to one target file. */
export const temporaryPathFor = (file: string): string => `${file}.tmp`;

export const writeFileAtomic = async (io: FileIo, file: string, data: Buffer | string): Promise<void> => {
  const temporary = temporaryPathFor(file);
  await io.mkdir(path.dirname(file));
  try {
    await io.writeBytes(temporary, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    await io.rename(temporary, file);
  } catch (error) {
    await io.remove(temporary).catch(() => undefined);
    throw error;
  }
};
