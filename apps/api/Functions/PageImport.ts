import fs from "fs";
import path from "path";
import { prisma } from "@omega/db";
import { revalidateWebPaths } from "./RevalidateWeb.js";

// Pages in the theme content format: content/pages/<slug>.json in a theme,
// each { title, body } where body is the block array the editor itself
// produces (see apps/web/lib/blocks/). Used when a theme is installed
// (seed missing pages) and from the admin (Pages → Importer: re-import a
// theme's pages, or upload such JSON files), so all of them follow the
// same rules.

export interface PageData {
  slug: string;
  title: string;
  body: unknown[];
}

export type PageImportStatus = "created" | "updated" | "skipped" | "failed";

export interface PageImportResult {
  slug: string;
  title?: string;
  status: PageImportStatus;
  error?: string;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Validates one page. `fallbackSlug` is the file name without .json, used
// when the JSON has no "slug" of its own (theme files don't: the file name
// is the slug).
export function parsePageData(raw: unknown, fallbackSlug?: string): PageData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Le fichier doit contenir un objet { title, body }.");
  const data = raw as Record<string, unknown>;
  const slug = String(typeof data.slug === "string" && data.slug.trim() ? data.slug : fallbackSlug ?? "")
    .trim()
    .toLowerCase();
  if (!SLUG_RE.test(slug)) throw new Error(`Adresse de page invalide : « ${slug || "(vide)"} » (lettres minuscules, chiffres et tirets).`);
  if (typeof data.title !== "string" || !data.title.trim()) throw new Error("Titre manquant (« title »).");
  if (!Array.isArray(data.body)) throw new Error("Contenu manquant : « body » doit être une liste de blocs.");
  return { slug, title: data.title.trim(), body: data.body };
}

// The active theme's folder (same rule as /themes/current: the one
// non-default folder with a theme.json), or null with only "default".
export function activeThemeDir(themesDir = path.resolve(process.cwd(), "Themes")): { id: string; name: string; dir: string } | null {
  if (!fs.existsSync(themesDir)) return null;
  for (const id of fs.readdirSync(themesDir)) {
    if (id.toLowerCase() === "default") continue;
    const manifestPath = path.join(themesDir, id, "theme.json");
    if (!fs.existsSync(manifestPath)) continue;
    let name = id;
    try {
      name = JSON.parse(fs.readFileSync(manifestPath, "utf-8")).name || id;
    } catch {
      // Unreadable manifest: keep the folder name.
    }
    return { id, name, dir: path.join(themesDir, id) };
  }
  return null;
}

// Language of the pages directly in content/pages/ — the site's default
// locale (see apps/web/i18n/routing.js). Other languages live in
// content/pages/<locale>/.
export const DEFAULT_PAGE_LOCALE = "fr";

const LOCALE_DIR_RE = /^[a-z]{2}$/;

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Languages a theme ships pages for: always the default one, plus each
// content/pages/<locale>/ folder (two lowercase letters, e.g. "en").
export function themePageLocales(themeDir: string): string[] {
  const pagesDir = path.join(themeDir, "content", "pages");
  const others = isDirectory(pagesDir)
    ? fs
        .readdirSync(pagesDir)
        .filter((name) => LOCALE_DIR_RE.test(name) && name !== DEFAULT_PAGE_LOCALE && isDirectory(path.join(pagesDir, name)))
        .sort()
    : [];
  return [DEFAULT_PAGE_LOCALE, ...others];
}

// Every page of a theme folder for `locale`, each parsed or with the
// reason it can't be imported: content/pages/<locale>/*.json for a
// language the theme has a folder for, content/pages/*.json otherwise
// (the default language, and any language the theme doesn't translate —
// exactly what every theme got before per-language folders existed).
export function readThemePages(
  themeDir: string,
  locale: string = DEFAULT_PAGE_LOCALE
): Array<{ slug: string; page?: PageData; error?: string }> {
  const rootDir = path.join(themeDir, "content", "pages");
  // `locale` comes from the request: it only selects one of the folders
  // actually found in the theme, and the path is built from that folder's
  // own name — never from the requested value.
  const localeFolder = themePageLocales(themeDir).find((name) => name !== DEFAULT_PAGE_LOCALE && name === locale);
  const pagesDir = localeFolder ? path.join(rootDir, localeFolder) : rootDir;
  if (!isDirectory(pagesDir)) return [];
  return fs
    .readdirSync(pagesDir)
    // Files only: a per-language folder is never a page.
    .filter((file) => file.endsWith(".json") && fs.statSync(path.join(pagesDir, file)).isFile())
    .sort()
    .map((file) => {
      const fallbackSlug = file.slice(0, -".json".length);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(pagesDir, file), "utf-8"));
        return { slug: fallbackSlug, page: parsePageData(raw, fallbackSlug) };
      } catch (err) {
        return { slug: fallbackSlug, error: (err as Error).message };
      }
    });
}

// Creates each page, or for one that already exists at that address in
// that locale: replaces its title and content when `overwrite`, otherwise
// leaves it alone (an owner's edits are never lost by default).
export async function importPages(
  pages: PageData[],
  { overwrite = false, locale = "fr" }: { overwrite?: boolean; locale?: string } = {}
): Promise<PageImportResult[]> {
  const results: PageImportResult[] = [];
  for (const page of pages) {
    try {
      const existing = await prisma.page.findUnique({
        where: { slug_locale: { slug: page.slug, locale } },
        select: { id: true },
      });
      if (existing && !overwrite) {
        results.push({ slug: page.slug, title: page.title, status: "skipped" });
        continue;
      }
      const body = JSON.stringify(page.body);
      if (existing) {
        await prisma.page.update({ where: { id: existing.id }, data: { title: page.title, body } });
      } else {
        await prisma.page.create({ data: { slug: page.slug, locale, title: page.title, body } });
      }
      results.push({ slug: page.slug, title: page.title, status: existing ? "updated" : "created" });
    } catch (err) {
      console.error(`Impossible d'importer la page "${page.slug}" :`, err);
      results.push({ slug: page.slug, title: page.title, status: "failed", error: (err as Error).message });
    }
  }

  const changed = results.filter((r) => r.status === "created" || r.status === "updated");
  if (changed.length > 0) {
    await revalidateWebPaths(changed.map((r) => ({ slug: r.slug, locale }))).catch(() => {});
  }
  return results;
}
