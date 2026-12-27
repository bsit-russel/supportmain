import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { MailFontView, RecommendedFontView, ReplyFontView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Readable } from 'node:stream';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { FILE_STORAGE, type FileStorage } from '../files/storage';
import { effectiveSignature } from './signatures';
import { agentName, fontStack, signatureBlock, wrapInFont } from './html';
import { loadMailSettings, mailIsOn } from './outbox';
import { licenceNoteFor, readRecommended, RECOMMENDED_FONTS } from './recommended-fonts';

export const MAX_FONT_BYTES = 5 * 1024 * 1024;
export const MAX_FONTS = 20;
type Format = MailFontView['format'];

const CONTENT_TYPES: Record<Format, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

/** The file's real type, from its first bytes (a renamed file is not accepted). */
export function fontFormat(content: Buffer, fileName: string): Format | null {
  const head = content.subarray(0, 4).toString('latin1');
  const ext = fileName.toLowerCase().split('.').pop();
  if (head === 'wOF2') return ext === 'woff2' ? 'woff2' : null;
  if (head === 'wOFF') return ext === 'woff' ? 'woff' : null;
  if (head === 'OTTO') return ext === 'otf' ? 'otf' : null;
  if (head === '\u0000\u0001\u0000\u0000' || head === 'true') return ext === 'ttf' ? 'ttf' : null;
  return null;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

interface FontRow {
  id: string;
  name: string;
  style: MailFontView['style'];
  format: Format;
  size_bytes: number;
  licence_note: string | null;
  uploaded_by: string | null;
  created_at: Date;
}

export function toFontView(r: FontRow): MailFontView {
  return {
    id: r.id,
    name: r.name,
    style: r.style,
    format: r.format,
    sizeBytes: r.size_bytes,
    licenceNote: r.licence_note,
    uploadedBy: r.uploaded_by,
    uploadedAt: r.created_at.toISOString(),
  };
}

export const FONT_SELECT = `SELECT f.id, f.name, f.style, f.format, f.size_bytes, f.licence_note,
       u.display_name AS uploaded_by, f.created_at
     FROM mail_fonts f LEFT JOIN users u ON u.id = f.uploaded_by_user_id`;

/** Fonts for public replies: uploaded by admins, apart from the few free ones shipped in api/fonts. */
@Injectable()
export class FontsService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  async upload(
    s: ActiveSession,
    file: { originalname: string; buffer: Buffer } | undefined,
    input: { name: string; style: string; licenceConfirmed: boolean; licenceNote: string | null },
    preset?: string,
  ): Promise<MailFontView> {
    if (!file) throw new BadRequestException('Choose a font file.');
    if (!input.licenceConfirmed) {
      throw new BadRequestException('Tick the box to confirm you hold a licence for this font.');
    }
    const name = input.name.trim();
    if (!NAME.test(name)) {
      throw new BadRequestException(
        'Name the font with letters, numbers, spaces, dots, dashes or underscores.',
      );
    }
    if (input.style !== 'sans' && input.style !== 'serif' && input.style !== 'mono') {
      throw new BadRequestException('Choose what the font looks like (sans, serif or mono).');
    }
    if (file.buffer.length === 0 || file.buffer.length > MAX_FONT_BYTES) {
      throw new BadRequestException('A font file may be up to 5 MB.');
    }
    const format = fontFormat(file.buffer, file.originalname);
    if (!format) {
      throw new BadRequestException('That is not a .woff2, .woff, .ttf or .otf font file.');
    }
    const note = input.licenceNote?.trim().slice(0, 2000) || null;
    const stored = await this.storage.put(s.organisationId, file.buffer);
    try {
      return await this.run(s, async (client) => {
        const count = await client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM mail_fonts',
        );
        if (count.rows[0]!.n >= MAX_FONTS) {
          throw new BadRequestException('Remove a font before adding another.');
        }
        const taken = await client.query('SELECT 1 FROM mail_fonts WHERE lower(name) = lower($1)', [
          name,
        ]);
        if (taken.rowCount) throw new BadRequestException('A font with that name already exists.');
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO mail_fonts (organisation_id, name, style, format, file_key, size_bytes,
                                   licence_note, uploaded_by_user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [
            s.organisationId,
            name,
            input.style,
            format,
            stored.key,
            stored.sizeBytes,
            note,
            s.userId,
          ],
        );
        await recordAudit(client, s.organisationId, {
          action: 'mail.font_uploaded',
          ...actorOf(s),
          // The licence confirmation is the point of the record: who, when, which font.
          details: {
            font: name,
            format,
            // Own uploads: the admin ticked that they hold a licence. Bundled: the open licence.
            ...(preset ? { bundled: preset, licence: 'OFL-1.1' } : { licenceConfirmed: true }),
          },
        });
        const row = await client.query<FontRow>(`${FONT_SELECT} WHERE f.id = $1`, [rows[0]!.id]);
        return toFontView(row.rows[0]!);
      });
    } catch (error) {
      await this.storage.remove(stored.key).catch(() => undefined);
      // Two uploads of the same name at once: the database index catches the second.
      if ((error as { code?: string }).code === '23505') {
        throw new BadRequestException('A font with that name already exists.');
      }
      throw error;
    }
  }

  /** The free fonts shipped with the app, and whether each is already added. */
  async recommended(s: ActiveSession): Promise<RecommendedFontView[]> {
    const have = await this.run(s, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        'SELECT lower(name) AS name FROM mail_fonts',
      );
      return new Set(rows.map((r) => r.name));
    });
    return RECOMMENDED_FONTS.map((f) => ({
      slug: f.slug,
      name: f.name,
      style: f.style,
      added: have.has(f.name.toLowerCase()),
    }));
  }

  /** Adds one of the shipped fonts: its open licence is filled in as the licence note. */
  async addRecommended(s: ActiveSession, slug: string): Promise<MailFontView> {
    const font = RECOMMENDED_FONTS.find((f) => f.slug === slug);
    if (!font) throw new NotFoundException('That is not one of the recommended fonts.');
    return this.upload(
      s,
      { originalname: `${font.slug}.woff2`, buffer: await readRecommended(font) },
      {
        name: font.name,
        style: font.style,
        // The bundled fonts are open-licence, so no personal licence needs confirming.
        licenceConfirmed: true,
        licenceNote: licenceNoteFor(font),
      },
      font.slug,
    );
  }

  async remove(s: ActiveSession, id: string): Promise<void> {
    const key = await this.run(s, async (client) => {
      const { rows } = await client.query<{ name: string; file_key: string }>(
        'DELETE FROM mail_fonts WHERE id = $1 RETURNING name, file_key',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('That font is not there.');
      // A removed font can't stay chosen.
      await client.query('UPDATE mail_settings SET reply_font_id = NULL WHERE reply_font_id = $1', [
        id,
      ]);
      await recordAudit(client, s.organisationId, {
        action: 'mail.font_removed',
        ...actorOf(s),
        details: { font: rows[0].name },
      });
      return rows[0].file_key;
    });
    // The font is gone either way; a file that can't be deleted now is only wasted space.
    await this.storage.remove(key).catch(() => undefined);
  }

  /** The file, for the browser to load as a web font. */
  async file(
    s: ActiveSession,
    id: string,
  ): Promise<{ content: Readable; contentType: string; sizeBytes: number }> {
    const row = await this.run(s, async (client) => {
      const { rows } = await client.query<{ file_key: string; format: Format; size_bytes: number }>(
        'SELECT file_key, format, size_bytes FROM mail_fonts WHERE id = $1',
        [id],
      );
      return rows[0];
    });
    if (!row) throw new NotFoundException('That font is not there.');
    return {
      content: this.storage.open(row.file_key),
      contentType: CONTENT_TYPES[row.format],
      sizeBytes: row.size_bytes,
    };
  }

  /** What the reply box needs: the chosen font and the family value to use. */
  /**
   * The signature as it will end the signed-in person's emails (name filled in, reply font),
   * for the reply box to show read-only. Built by the same code as the sent email.
   */
  replySignature(s: ActiveSession): Promise<{ html: string }> {
    return this.run(s, async (client) => {
      const settings = await loadMailSettings(client);
      const user = await client.query<{ display_name: string }>(
        'SELECT display_name FROM users WHERE id = $1',
        [s.userId],
      );
      const agent = agentName(user.rows[0]?.display_name ?? '');
      const f = (
        await client.query<{ name: string; style: string }>(
          `SELECT f.name, f.style FROM mail_settings m JOIN mail_fonts f ON f.id = m.reply_font_id`,
        )
      ).rows[0];
      const font = f ? fontStack(f.name, f.style) : null;
      const signature = (await effectiveSignature(client, s.userId, settings?.signature ?? null))
        .html;
      return { html: wrapInFont(signatureBlock(signature, agent), font) };
    });
  }

  replyFont(s: ActiveSession): Promise<ReplyFontView> {
    return this.run(s, async (client) => {
      const settings = await loadMailSettings(client);
      const emailOn = mailIsOn(settings);
      const { rows } = await client.query<{
        id: string;
        name: string;
        style: string;
        format: Format;
      }>(
        `SELECT f.id, f.name, f.style, f.format FROM mail_settings m
         JOIN mail_fonts f ON f.id = m.reply_font_id`,
      );
      const f = rows[0];
      if (!f) return { stack: null, font: null, emailOn };
      return {
        stack: fontStack(f.name, f.style),
        font: { id: f.id, name: f.name, format: f.format },
        emailOn,
      };
    });
  }
}
