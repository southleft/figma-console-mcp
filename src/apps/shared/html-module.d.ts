/** Wrangler bundles .html imports as text (its default module rules). */
declare module "*.html" {
	const html: string;
	export default html;
}
