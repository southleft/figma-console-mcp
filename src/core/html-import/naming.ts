/**
 * Layer names (spec §8.2). Priority: data-figma-name → aria-label → semantic name →
 * data-testid/data-component → #id (unless hash-like) → first meaningful class → tag.
 *
 * Utility and generated class names (Tailwind, CSS modules, styled-components, emotion, Svelte)
 * are skipped so a layer isn't called "Flex items center gap 4". Every name is page-derived, so it
 * is sanitized (control characters stripped, white space collapsed) and capped at 60 characters.
 */

export const NAME_MAX = 60;

/** Lower rank wins when simplify merges two layers (spec §8.1). */
export const NAME_RANK = {
	figma: 0,
	aria: 1,
	semantic: 2,
	testid: 3,
	id: 4,
	cls: 5,
	tag: 6,
} as const;

export interface NamedResult {
	name: string;
	rank: number;
}

/**
 * C0/C1 controls, zero-width and bidi-override characters (page text can use them to disguise a
 * layer name). Built from code points so the source holds no invisible characters itself.
 */
const INVISIBLE_CHARS = new RegExp(
	`[${[
		[0x00, 0x1f],
		[0x7f, 0x9f],
		[0x200b, 0x200f],
		[0x2028, 0x202e],
		[0x2066, 0x2069],
		[0xfeff, 0xfeff],
	]
		.map(
			([a, b]) =>
				`\\u{${(a as number).toString(16)}}-\\u{${(b as number).toString(16)}}`,
		)
		.join("")}]`,
	"gu",
);

/** Strips control characters, collapses white space, caps the length. */
export function sanitizeName(text: string, max = NAME_MAX): string {
	const t = text.replace(INVISIBLE_CHARS, " ").replace(/\s+/g, " ").trim();
	if (t.length <= max) return t;
	return `${t.slice(0, max - 1).trimEnd()}…`;
}

const TW_VARIANT =
	/^(?:sm|md|lg|xl|2xl|3xl|hover|focus|focus-within|focus-visible|active|visited|disabled|dark|light|first|last|odd|even|before|after|placeholder|motion-safe|motion-reduce|print|rtl|ltr|group(?:-[\w-]+)?|peer(?:-[\w-]+)?|aria-[\w-]+|data-[\w-]+|supports-[\w-]+|max-[\w-]+|min-[\w-]+|\[[^\]]*\]):/;

const TW_UTILITY = new RegExp(
	[
		"^-?(?:m|p)[trblxyse]?-",
		"^(?:flex|grid|block|inline|inline-block|inline-flex|inline-grid|contents|table|hidden|flow-root)$",
		"^inline-",
		"^flex-",
		"^grid-",
		"^(?:w|h|size)-",
		"^(?:min|max)-",
		"^gap-",
		"^space-",
		"^divide-",
		"^text-",
		"^font-",
		"^leading-",
		"^tracking-",
		"^bg-",
		"^from-",
		"^via-",
		"^to-",
		"^border",
		"^rounded",
		"^shadow",
		"^ring",
		"^outline",
		"^opacity-",
		"^-?z-",
		"^-?(?:top|left|right|bottom|start|end)-",
		"^-?inset",
		"^items-",
		"^justify-",
		"^content-",
		"^self-",
		"^place-",
		"^order-",
		"^col-",
		"^row-",
		"^overflow",
		"^(?:relative|absolute|fixed|sticky|static)$",
		"^transition",
		"^duration-",
		"^delay-",
		"^ease-",
		"^animate-",
		"^transform",
		"^-?translate-",
		"^-?rotate-",
		"^-?scale-",
		"^-?skew-",
		"^origin-",
		"^cursor-",
		"^select-",
		"^pointer-events-",
		"^sr-only$",
		"^not-sr-only$",
		"^container$",
		"^mx-auto$",
		"^truncate$",
		"^antialiased$",
		"^(?:underline|uppercase|lowercase|capitalize|italic|not-italic|line-through|no-underline)$",
		"^(?:grow|shrink)(?:-|$)",
		"^basis-",
		"^aspect-",
		"^object-",
		"^fill-",
		"^stroke-",
		"^decoration-",
		"^underline-offset-",
		"^whitespace-",
		"^break-",
		"^list-",
		"^align-",
		"^backdrop-",
		"^blur",
		"^drop-shadow",
		"^line-clamp-",
		"^columns-",
		"^isolate$",
		"^mix-blend-",
		"^will-change-",
		"^\\[.*\\]$",
	].join("|"),
);

/** Spec §8.2 utility/hashed class filter. */
export function isUtilityClass(cls: string): boolean {
	const c = cls.trim();
	if (!c) return true;
	if (c.startsWith("!")) return isUtilityClass(c.slice(1));
	if (TW_VARIANT.test(c)) return true;
	if (/[[\]:]/.test(c) && /\[.*\]/.test(c)) return true;
	if (TW_UTILITY.test(c)) return true;
	// CSS modules: `Card_root__a1B2c`, `button_x7Yz9`. The hash part must look generated (a
	// digit or an upper-case letter), so BEM elements such as `card__title` keep their names.
	const tail = c.slice(c.lastIndexOf("_") + 1);
	if (/_[a-zA-Z0-9]{5,}$/.test(c) && /[0-9]/.test(tail)) return true;
	if (/__[a-zA-Z0-9-]{5}$/.test(c) && /[0-9A-Z]/.test(tail)) return true;
	// styled-components: `sc-bdVaJa` and the 6–8 char mixed-case hash class next to it. camelCase
	// words (`heroBox`, `navItem`) have segments of 3+ letters; hashes (`bdVaJa`) don't.
	if (/^sc-[a-zA-Z0-9]+$/.test(c)) return true;
	if (/^[a-zA-Z]{6,8}$/.test(c) && /[a-z]/.test(c) && /[A-Z]/.test(c)) {
		const segments = c.split(/(?=[A-Z])/).slice(1);
		if (segments.some((s) => s.length <= 2)) return true;
	}
	// emotion / Svelte.
	if (/^css-[a-z0-9]+(?:-[a-zA-Z0-9]+)?$/.test(c)) return true;
	if (/^svelte-[a-z0-9]+$/.test(c)) return true;
	// Pure hashes and numbers.
	if (/^[a-z]?[0-9a-f]{6,}$/i.test(c) && /[0-9]/.test(c)) return true;
	return false;
}

/** "hero-section" → "Hero section", "cardTitle" → "Card title", "card__title--lg" → "Card title lg". */
export function humanize(s: string): string {
	const words = s
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[-_\s./]+/)
		.filter(Boolean)
		.map((w) => w.toLowerCase());
	if (!words.length) return "";
	const first = words[0] as string;
	words[0] = first.charAt(0).toUpperCase() + first.slice(1);
	return words.join(" ");
}

/** `/^[a-z]*[-_]?[0-9a-f]{6,}$/i` or React's `:r1:` ids (spec §8.2). */
export function isHashLikeId(id: string): boolean {
	return (
		/^[a-z]*[-_]?[0-9a-f]{6,}$/i.test(id) ||
		/^:r[0-9a-z]+:$/i.test(id) ||
		/^«r[0-9a-z]+»$/i.test(id)
	);
}

const ICON_STYLE_CLASSES = new Set([
	"fa",
	"fas",
	"far",
	"fab",
	"fal",
	"fat",
	"fad",
	"fa-solid",
	"fa-regular",
	"fa-brands",
	"fa-light",
	"fa-thin",
	"fa-duotone",
	"fa-sharp",
	"fa-fw",
	"fa-lg",
	"fa-sm",
	"fa-xs",
	"fa-spin",
	"fa-pulse",
	"bi",
	"icon",
	"lucide",
]);

/** `lucide-search`, `icon-search`, `fa-search`, `bi-search` → "search". */
export function iconNameFromClasses(classes: readonly string[]): string | null {
	for (const c of classes) {
		const lc = c.toLowerCase();
		if (ICON_STYLE_CLASSES.has(lc) || /^fa-\d+x$/.test(lc)) continue;
		const m =
			/^(?:lucide|icon|fa|bi|ti|ri|mdi|material-icons|heroicon|ph)-([a-z0-9][a-z0-9-]*)$/.exec(
				lc,
			);
		if (m) return m[1] as string;
	}
	return null;
}

export interface NameInput {
	tag: string;
	attrs?: {
		id?: string;
		cls?: string;
		role?: string;
		aria?: string;
		alt?: string;
		testid?: string;
		figma?: string;
		title?: string;
		ph?: string;
		type?: string;
		name?: string;
	};
	/** The node's own text (text layers, button/link labels). */
	text?: string;
	/** First heading text inside (sections). */
	heading?: string;
	/** `<title>` of an inline SVG. */
	svgTitle?: string;
}

function semanticName(n: NameInput): string | null {
	const tag = n.tag.toLowerCase();
	const role = (n.attrs?.role ?? "").toLowerCase();
	const label = (prefix: string, text?: string) => {
		const t = text ? sanitizeName(text, NAME_MAX - prefix.length - 3) : "";
		return t ? `${prefix} — ${t}` : prefix;
	};
	if (tag === "button" || role === "button") return label("Button", n.text);
	switch (tag) {
		case "header":
			return "Header";
		case "nav":
			return "Navigation";
		case "main":
			return "Main";
		case "footer":
			return "Footer";
		case "aside":
			return "Sidebar";
		case "section":
			return label("Section", n.heading);
		case "article":
			return "Article";
		case "form":
			return "Form";
		case "a":
			return label("Link", n.text);
		case "ul":
		case "ol":
			return "List";
		case "li":
			return "List item";
		case "img":
			return label("Image", n.attrs?.alt);
		case "input":
			return label("Input", n.attrs?.ph || n.attrs?.type || "text");
		case "select":
			return "Select";
		case "textarea":
			return "Textarea";
		case "table":
			return "Table";
		case "tr":
			return "Row";
		case "td":
		case "th":
			return "Cell";
		case "figure":
			return "Figure";
		case "video":
			return "Video";
		case "iframe":
			return "Embed";
		case "h1":
		case "h2":
		case "h3":
		case "h4":
		case "h5":
		case "h6":
		case "p":
			return n.text ? sanitizeName(n.text) : null;
		default:
			return null;
	}
}

/** Spec §8.2 priority order; returns the name and its rank. */
export function nameFor(n: NameInput): NamedResult {
	const a = n.attrs ?? {};
	const pick = (s: string | undefined, rank: number): NamedResult | null => {
		const t = s ? sanitizeName(s) : "";
		return t ? { name: t, rank } : null;
	};
	const tag = n.tag.toLowerCase();
	const classes = (a.cls ?? "").split(/\s+/).filter(Boolean).slice(0, 40);
	return (
		pick(a.figma, NAME_RANK.figma) ??
		pick(a.aria, NAME_RANK.aria) ??
		(tag === "svg" || tag === "i"
			? (() => {
					const fromTitle = pick(n.svgTitle, NAME_RANK.semantic);
					if (fromTitle && tag === "svg") return fromTitle;
					const icon = iconNameFromClasses(classes);
					if (icon)
						return {
							name: sanitizeName(`Icon/${icon}`),
							rank: NAME_RANK.semantic,
						};
					return tag === "svg"
						? { name: "Vector", rank: NAME_RANK.semantic }
						: null;
				})()
			: pick(semanticName(n) ?? undefined, NAME_RANK.semantic)) ??
		pick(a.testid, NAME_RANK.testid) ??
		(a.id && !isHashLikeId(a.id)
			? pick(humanize(a.id) || a.id, NAME_RANK.id)
			: null) ??
		(() => {
			const c = classes.find((x) => !isUtilityClass(x));
			return c ? pick(humanize(c), NAME_RANK.cls) : null;
		})() ??
		(n.text &&
		(tag === "#text" || tag === "span" || tag === "div" || tag === "label")
			? pick(n.text, NAME_RANK.semantic)
			: null) ?? {
			name: tag.startsWith("#") || tag.startsWith("::") ? tag : "Frame",
			rank: NAME_RANK.tag,
		}
	);
}

/** Text layers are named by their content, like Figma's auto-name (spec §8.2). */
export function textLayerName(
	characters: string,
	explicit?: NamedResult,
): NamedResult {
	if (explicit && explicit.rank <= NAME_RANK.aria) return explicit;
	const t = sanitizeName(characters);
	return t
		? { name: t, rank: NAME_RANK.semantic }
		: (explicit ?? { name: "Text", rank: NAME_RANK.tag });
}

/** Extracts the `<title>` of serialized SVG markup. */
export function svgTitle(markup: string | undefined): string | undefined {
	if (!markup) return undefined;
	const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(markup.slice(0, 4000));
	if (!m) return undefined;
	const t = (m[1] as string)
		.replace(/<[^>]*>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
	return t.trim() || undefined;
}
