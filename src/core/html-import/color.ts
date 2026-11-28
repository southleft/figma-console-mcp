/**
 * Color-space conversions for HTML import (spec §3.1 color.ts, §10.3).
 *
 * Chrome serializes computed colors in the space they were authored in (`oklch(…)`, `lab(…)`,
 * `color(display-p3 …)`), so the normalizer needs real conversions to get an sRGB paint, and
 * design-system matching needs CIEDE2000 to decide "imperceptibly different". Everything here is
 * pure math on plain numbers: no DOM, no Node built-ins (the Worker bundles it).
 *
 * Conventions: RGB channels are 0–1 floats; Lab is CIE L* 0–100; hues are degrees.
 */

export type Vec3 = [number, number, number];
type Mat3 = readonly [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
];

function mul(m: Mat3, v: Vec3): Vec3 {
	return [
		m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
		m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
		m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
	];
}

// Matrices from CSS Color 4 §18 (sample code), D65 unless noted.
const LIN_SRGB_TO_XYZ: Mat3 = [
	0.4123907992659595, 0.357584339383878, 0.1804807884018343,
	0.21263900587151036, 0.715168678767756, 0.07219231536073371,
	0.01933081871559185, 0.11919477979462598, 0.9505321522496606,
];
const XYZ_TO_LIN_SRGB: Mat3 = [
	3.2409699419045213, -1.5373831775700935, -0.4986107602930033,
	-0.9692436362808798, 1.8759675015077206, 0.04155505740717561,
	0.05563007969699361, -0.20397695888897657, 1.0569715142428786,
];
const LIN_P3_TO_XYZ: Mat3 = [
	0.4865709486482162, 0.26566769316909306, 0.1982172852343625,
	0.2289745640697488, 0.6917385218365064, 0.079286914093745, 0,
	0.04511338185890264, 1.043944368900976,
];
const XYZ_TO_LIN_P3: Mat3 = [
	2.493496911941425, -0.9313836179191239, -0.40271078445071684,
	-0.8294889695615747, 1.7626640603183463, 0.023624685841943577,
	0.03584583024378447, -0.07617238926804182, 0.9568845240076872,
];
const LIN_A98_TO_XYZ: Mat3 = [
	0.5766690429101305, 0.1855582379065463, 0.1882286462349947,
	0.29734497525053605, 0.6273635662554661, 0.07529145849399788,
	0.02703136138641234, 0.07068885253582723, 0.9913375368376388,
];
const LIN_REC2020_TO_XYZ: Mat3 = [
	0.6369580483012914, 0.14461690358620832, 0.1688809751641721,
	0.2627002120112671, 0.6779980715188708, 0.05930171646986196, 0,
	0.028072693049087428, 1.060985057710791,
];
/** Bradford chromatic adaptation D50 → D65. */
const D50_TO_D65: Mat3 = [
	0.9554734527042182, -0.023098536874261423, 0.0632593086610217,
	-0.028369706963208136, 1.0099954580058226, 0.021041398966943008,
	0.012314001688319899, -0.020507696433477912, 1.3303659366080753,
];
const D50_WHITE: Vec3 = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];
const D65_WHITE: Vec3 = [0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329];

/** sRGB transfer (gamma-encoded → linear), sign-preserving for out-of-gamut values. */
export function srgbToLinear(c: number): number {
	const a = Math.abs(c);
	const v = a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4;
	return c < 0 ? -v : v;
}

export function linearToSrgb(c: number): number {
	const a = Math.abs(c);
	const v = a <= 0.0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - 0.055;
	return c < 0 ? -v : v;
}

function a98ToLinear(c: number): number {
	const v = Math.abs(c) ** (563 / 256);
	return c < 0 ? -v : v;
}

function rec2020ToLinear(c: number): number {
	const alpha = 1.09929682680944;
	const beta = 0.018053968510807;
	const a = Math.abs(c);
	const v = a < beta * 4.5 ? a / 4.5 : ((a + alpha - 1) / alpha) ** (1 / 0.45);
	return c < 0 ? -v : v;
}

function linearSrgbFromXyz(xyz: Vec3): Vec3 {
	return mul(XYZ_TO_LIN_SRGB, xyz);
}

function encodeSrgb(lin: Vec3): Vec3 {
	return [linearToSrgb(lin[0]), linearToSrgb(lin[1]), linearToSrgb(lin[2])];
}

/** Display P3 (gamma-encoded, same transfer as sRGB) → sRGB, unclamped. */
export function displayP3ToSrgb(rgb: Vec3): Vec3 {
	const lin: Vec3 = [
		srgbToLinear(rgb[0]),
		srgbToLinear(rgb[1]),
		srgbToLinear(rgb[2]),
	];
	return encodeSrgb(linearSrgbFromXyz(mul(LIN_P3_TO_XYZ, lin)));
}

/** sRGB → Display P3 (gamma-encoded), for round-trip tests and future p3 output. */
export function srgbToDisplayP3(rgb: Vec3): Vec3 {
	const lin: Vec3 = [
		srgbToLinear(rgb[0]),
		srgbToLinear(rgb[1]),
		srgbToLinear(rgb[2]),
	];
	const p3 = mul(XYZ_TO_LIN_P3, mul(LIN_SRGB_TO_XYZ, lin));
	return encodeSrgb(p3);
}

export function a98ToSrgb(rgb: Vec3): Vec3 {
	const lin: Vec3 = [
		a98ToLinear(rgb[0]),
		a98ToLinear(rgb[1]),
		a98ToLinear(rgb[2]),
	];
	return encodeSrgb(linearSrgbFromXyz(mul(LIN_A98_TO_XYZ, lin)));
}

export function rec2020ToSrgb(rgb: Vec3): Vec3 {
	const lin: Vec3 = [
		rec2020ToLinear(rgb[0]),
		rec2020ToLinear(rgb[1]),
		rec2020ToLinear(rgb[2]),
	];
	return encodeSrgb(linearSrgbFromXyz(mul(LIN_REC2020_TO_XYZ, lin)));
}

export function xyzD65ToSrgb(xyz: Vec3): Vec3 {
	return encodeSrgb(linearSrgbFromXyz(xyz));
}

export function xyzD50ToSrgb(xyz: Vec3): Vec3 {
	return xyzD65ToSrgb(mul(D50_TO_D65, xyz));
}

export function linearSrgbToSrgb(lin: Vec3): Vec3 {
	return encodeSrgb(lin);
}

/** OKLab (L 0–1) → sRGB, unclamped. */
export function oklabToSrgb(lab: Vec3): Vec3 {
	const [L, a, b] = lab;
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return encodeSrgb([
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	]);
}

export function oklchToSrgb(lch: Vec3): Vec3 {
	const h = (lch[2] * Math.PI) / 180;
	return oklabToSrgb([lch[0], lch[1] * Math.cos(h), lch[1] * Math.sin(h)]);
}

const LAB_KAPPA = 24389 / 27;
const LAB_EPSILON = 216 / 24389;

function labToXyz(lab: Vec3, white: Vec3): Vec3 {
	const [L, a, b] = lab;
	const fy = (L + 16) / 116;
	const fx = a / 500 + fy;
	const fz = fy - b / 200;
	const x = fx ** 3 > LAB_EPSILON ? fx ** 3 : (116 * fx - 16) / LAB_KAPPA;
	const y = L > LAB_KAPPA * LAB_EPSILON ? fy ** 3 : L / LAB_KAPPA;
	const z = fz ** 3 > LAB_EPSILON ? fz ** 3 : (116 * fz - 16) / LAB_KAPPA;
	return [x * white[0], y * white[1], z * white[2]];
}

function xyzToLab(xyz: Vec3, white: Vec3): Vec3 {
	const f = (t: number) =>
		t > LAB_EPSILON ? Math.cbrt(t) : (LAB_KAPPA * t + 16) / 116;
	const fx = f(xyz[0] / white[0]);
	const fy = f(xyz[1] / white[1]);
	const fz = f(xyz[2] / white[2]);
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CSS lab() is CIE Lab relative to D50 (CSS Color 4 §9). */
export function cssLabToSrgb(lab: Vec3): Vec3 {
	return xyzD50ToSrgb(labToXyz(lab, D50_WHITE));
}

export function cssLchToSrgb(lch: Vec3): Vec3 {
	const h = (lch[2] * Math.PI) / 180;
	return cssLabToSrgb([lch[0], lch[1] * Math.cos(h), lch[1] * Math.sin(h)]);
}

/** HSL (h degrees, s and l 0–1) → sRGB. */
export function hslToSrgb(h: number, s: number, l: number): Vec3 {
	const hue = (((h % 360) + 360) % 360) / 30;
	const a = s * Math.min(l, 1 - l);
	const f = (n: number) => {
		const k = (n + hue) % 12;
		return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
	};
	return [f(0), f(8), f(4)];
}

/** HWB (h degrees, w and b 0–1) → sRGB. */
export function hwbToSrgb(h: number, w: number, b: number): Vec3 {
	if (w + b >= 1) {
		const gray = w / (w + b);
		return [gray, gray, gray];
	}
	const rgb = hslToSrgb(h, 1, 0.5);
	return [
		rgb[0] * (1 - w - b) + w,
		rgb[1] * (1 - w - b) + w,
		rgb[2] * (1 - w - b) + w,
	];
}

export function clamp01(v: number): number {
	if (!Number.isFinite(v)) return 0;
	return v < 0 ? 0 : v > 1 ? 1 : v;
}

function hex2(v: number): string {
	return Math.round(clamp01(v) * 255)
		.toString(16)
		.padStart(2, "0");
}

/** "#rrggbb", or "#rrggbbaa" when alpha < 1 (8-bit rounding, lowercase). */
export function toHex(c: {
	r: number;
	g: number;
	b: number;
	a?: number;
}): string {
	const base = `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
	const a = c.a ?? 1;
	return Math.round(clamp01(a) * 255) < 255 ? `${base}${hex2(a)}` : base;
}

/** sRGB (0–1, gamma-encoded) → CIE Lab with a D65 white, as ΔE matching uses (spec §10.3). */
export function srgbToLab(rgb: Vec3): Vec3 {
	const lin: Vec3 = [
		srgbToLinear(clamp01(rgb[0])),
		srgbToLinear(clamp01(rgb[1])),
		srgbToLinear(clamp01(rgb[2])),
	];
	return xyzToLab(mul(LIN_SRGB_TO_XYZ, lin), D65_WHITE);
}

/**
 * CIEDE2000 colour difference (Sharma, Wu & Dalal 2005), kL = kC = kH = 1. Checked against the
 * paper's test pairs in color.test.ts.
 */
export function deltaE2000(lab1: Vec3, lab2: Vec3): number {
	const [L1, a1, b1] = lab1;
	const [L2, a2, b2] = lab2;
	const rad = Math.PI / 180;
	const C1 = Math.hypot(a1, b1);
	const C2 = Math.hypot(a2, b2);
	const Cbar = (C1 + C2) / 2;
	const Cbar7 = Cbar ** 7;
	const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
	const a1p = (1 + G) * a1;
	const a2p = (1 + G) * a2;
	const C1p = Math.hypot(a1p, b1);
	const C2p = Math.hypot(a2p, b2);
	const hp = (b: number, ap: number) => {
		if (b === 0 && ap === 0) return 0;
		const h = Math.atan2(b, ap) / rad;
		return h < 0 ? h + 360 : h;
	};
	const h1p = hp(b1, a1p);
	const h2p = hp(b2, a2p);
	const dLp = L2 - L1;
	const dCp = C2p - C1p;
	let dhp = 0;
	if (C1p * C2p !== 0) {
		dhp = h2p - h1p;
		if (dhp > 180) dhp -= 360;
		else if (dhp < -180) dhp += 360;
	}
	const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);
	const Lbarp = (L1 + L2) / 2;
	const Cbarp = (C1p + C2p) / 2;
	let hbarp = h1p + h2p;
	if (C1p * C2p !== 0) {
		if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
		else if (h1p + h2p < 360) hbarp = (h1p + h2p + 360) / 2;
		else hbarp = (h1p + h2p - 360) / 2;
	}
	const T =
		1 -
		0.17 * Math.cos((hbarp - 30) * rad) +
		0.24 * Math.cos(2 * hbarp * rad) +
		0.32 * Math.cos((3 * hbarp + 6) * rad) -
		0.2 * Math.cos((4 * hbarp - 63) * rad);
	const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
	const Cbarp7 = Cbarp ** 7;
	const Rc = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 25 ** 7));
	const Sl =
		1 + (0.015 * (Lbarp - 50) ** 2) / Math.sqrt(20 + (Lbarp - 50) ** 2);
	const Sc = 1 + 0.045 * Cbarp;
	const Sh = 1 + 0.015 * Cbarp * T;
	const Rt = -Math.sin(2 * dTheta * rad) * Rc;
	return Math.sqrt(
		(dLp / Sl) ** 2 +
			(dCp / Sc) ** 2 +
			(dHp / Sh) ** 2 +
			Rt * (dCp / Sc) * (dHp / Sh),
	);
}

/** ΔE2000 between two sRGB colors (alpha ignored; ds-match compares alpha separately). */
export function deltaESrgb(c1: Vec3, c2: Vec3): number {
	return deltaE2000(srgbToLab(c1), srgbToLab(c2));
}
