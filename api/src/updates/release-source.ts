import type { ChangelogEntry } from '@supportmain/shared';
import { compareVersions, parseChangelog, VERSION_PATTERN } from './changelog';

export interface LatestRelease {
  version: string;
  changelog: ChangelogEntry[];
}

/** Where new versions are found. The real one asks GitHub; tests supply their own. */
export interface ReleaseSource {
  latest(): Promise<LatestRelease>;
}

export const RELEASE_SOURCE = Symbol('RELEASE_SOURCE');

const TIMEOUT_MS = 10_000;

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'SupportMain-update-check', accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
  });
  if (response.status === 404) throw new Error('No published release was found.');
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  const text = await response.text();
  if (text.length > 1_000_000) throw new Error('The answer was unexpectedly large.');
  return text;
}

/**
 * The newest server release among a repository's releases. Only plain `vX.Y.Z` tags count, so
 * other things published in the same repository (the desktop app's `desktop-vX.Y.Z` and its
 * `desktop-latest` update list) are never taken for a server update; drafts and pre-releases
 * are skipped too. GitHub's own "latest release" answer can't be used, because it may be one
 * of those.
 */
export function newestServerTag(releases: unknown): string | null {
  if (!Array.isArray(releases)) return null;
  let best: string | null = null;
  for (const release of releases as Record<string, unknown>[]) {
    if (!release || release.draft === true || release.prerelease === true) continue;
    const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
    const match = /^v(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(tag);
    if (!match || !VERSION_PATTERN.test(match[1]!)) continue;
    if (best === null || compareVersions(match[1]!, best.slice(1)) > 0) best = tag;
  }
  return best;
}

/**
 * The latest tagged release (vX.Y.Z) of one GitHub repository and its CHANGELOG.md at that tag.
 * This is the only outgoing connection of the updater (api.github.com and
 * raw.githubusercontent.com); it carries no information about this installation.
 */
export class GithubReleaseSource implements ReleaseSource {
  constructor(private readonly repo: string) {}

  async latest(): Promise<LatestRelease> {
    const tag = newestServerTag(
      JSON.parse(
        await fetchText(`https://api.github.com/repos/${this.repo}/releases?per_page=100`),
      ),
    );
    if (!tag) throw new Error('No published release was found.');
    const version = tag.replace(/^v/, '');
    if (!VERSION_PATTERN.test(version)) throw new Error('The latest release has an odd version.');
    let changelog: ChangelogEntry[] = [];
    try {
      changelog = parseChangelog(
        await fetchText(`https://raw.githubusercontent.com/${this.repo}/${tag}/CHANGELOG.md`),
      );
    } catch {
      // A missing changelog must not stop the update itself.
    }
    return { version, changelog };
  }
}
