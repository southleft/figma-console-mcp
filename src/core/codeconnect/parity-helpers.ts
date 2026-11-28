/**
 * Name and value normalization shared with the props-parity adherence check
 * (spec §4.11, §8 item 7). The helpers live in
 * `src/core/adherence/props-parity.ts`; this module re-exports them so the
 * Code Connect mapping and figma_check_design_parity fold names, synonyms and
 * state values the same way, and adds the one helper only Code Connect uses.
 */

import { norm } from "../adherence/props-parity.js";

export {
	BOOLEAN_VALUES,
	baseState,
	DATA_AXIS,
	INTERACTION_STATES,
	isNumericValue,
	norm,
	normValue,
	OFF_VALUES,
	RESPONSIVE_AXIS,
	RUNTIME_PROPS,
	RUNTIME_STATES,
	STATE_AXIS,
	stripFlag,
	VALUE_SYNONYMS,
} from "../adherence/props-parity.js";

/** BOOLEAN_VALUES member that means "on". */
export function isTruthyBooleanValue(v: string): boolean {
	const n = norm(v);
	return n === "true" || n === "yes" || n === "on";
}
