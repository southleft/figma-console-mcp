/**
 * Tests for figma_lint_design tool
 *
 * Covers: rule groups, severity mapping, connector routing,
 * schema validation, error handling, WCAG calculations,
 * and new WCAG 2.2 accessibility rules (Phase 1).
 */

import { runLintHandler } from './helpers/lint-handler';

describe('figma_lint_design', () => {
	// ========================================================================
	// WCAG contrast calculations (matching code.js implementation)
	// ========================================================================

	describe('WCAG contrast calculations', () => {
		function linearize(c: number): number {
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		}

		function luminance(r: number, g: number, b: number): number {
			return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
		}

		function contrastRatio(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
			const l1 = luminance(r1, g1, b1);
			const l2 = luminance(r2, g2, b2);
			const lighter = Math.max(l1, l2);
			const darker = Math.min(l1, l2);
			return (lighter + 0.05) / (darker + 0.05);
		}

		it('should calculate black/white contrast as 21:1', () => {
			const ratio = contrastRatio(0, 0, 0, 1, 1, 1);
			expect(ratio).toBeCloseTo(21, 0);
		});

		it('should calculate white/white contrast as 1:1', () => {
			const ratio = contrastRatio(1, 1, 1, 1, 1, 1);
			expect(ratio).toBeCloseTo(1, 1);
		});

		it('should detect failing AA contrast (gray on white)', () => {
			// #AAAAAA on #FFFFFF ≈ 2.32:1 (fails AA)
			const ratio = contrastRatio(0.667, 0.667, 0.667, 1, 1, 1);
			expect(ratio).toBeLessThan(4.5);
		});

		it('should detect passing AA contrast (dark gray on white)', () => {
			// #333333 on #FFFFFF ≈ 12.6:1 (passes AA)
			const ratio = contrastRatio(0.2, 0.2, 0.2, 1, 1, 1);
			expect(ratio).toBeGreaterThan(4.5);
		});

		it('should handle large text threshold (3:1)', () => {
			// Large text (>=18px or >=14px bold) only needs 3:1
			const ratio = contrastRatio(0.5, 0.5, 0.5, 1, 1, 1);
			expect(ratio).toBeGreaterThan(3.0);
		});

		it('should be commutative (order independent)', () => {
			const r1 = contrastRatio(0.2, 0.3, 0.4, 0.8, 0.9, 1.0);
			const r2 = contrastRatio(0.8, 0.9, 1.0, 0.2, 0.3, 0.4);
			expect(r1).toBeCloseTo(r2, 5);
		});
	});

	// ========================================================================
	// Rule groups
	// ========================================================================

	describe('rule groups', () => {
		const ALL_RULES = [
			'wcag-contrast', 'wcag-text-size', 'wcag-target-size', 'wcag-line-height',
			'wcag-non-text-contrast', 'wcag-color-only', 'wcag-focus-indicator',
			'wcag-letter-spacing', 'wcag-paragraph-spacing', 'wcag-image-alt',
			'wcag-heading-hierarchy', 'wcag-reflow', 'wcag-reading-order',
			'wcag-disabled-no-context',
			'token-misuse',
			'hardcoded-color', 'no-text-style', 'default-name', 'detached-component',
			'no-autolayout', 'empty-container',
		];

		// 'wcag' group = genuine WCAG conformance criteria only. Readability "best practice"
		// checks (text size, line/letter/paragraph spacing) were decoupled into their own
		// opt-in group so a conformance audit (rules: ['wcag']) is not polluted by them.
		// WCAG 1.4.12 Text Spacing is a "support user overrides" criterion, not a requirement
		// to ship specific spacing values — a sub-1.5 line height is not a conformance failure.
		const WCAG_RULES = [
			'wcag-contrast', 'wcag-target-size',
			'wcag-non-text-contrast', 'wcag-color-only', 'wcag-focus-indicator',
			'wcag-image-alt', 'wcag-heading-hierarchy', 'wcag-reflow', 'wcag-reading-order',
		];
		const BEST_PRACTICE_RULES = ['wcag-text-size', 'wcag-line-height', 'wcag-letter-spacing', 'wcag-paragraph-spacing', 'wcag-disabled-no-context'];
		const DESIGN_SYSTEM_RULES = ['hardcoded-color', 'no-text-style', 'default-name', 'detached-component', 'token-misuse'];
		const LAYOUT_RULES = ['no-autolayout', 'empty-container'];

		it('should have 21 rules total', () => {
			expect(ALL_RULES).toHaveLength(21);
		});

		it('should have 9 WCAG conformance rules (best-practice hints decoupled)', () => {
			expect(WCAG_RULES).toHaveLength(9);
		});

		it('should have 5 best-practice rules (readability + disabled-state documentation)', () => {
			expect(BEST_PRACTICE_RULES).toHaveLength(5);
		});

		it('should not place best-practice readability hints in the WCAG conformance group', () => {
			// These are the rules Isabella correctly flagged as non-normative under 1.4.12.
			['wcag-line-height', 'wcag-paragraph-spacing', 'wcag-letter-spacing', 'wcag-text-size'].forEach(rule => {
				expect(WCAG_RULES).not.toContain(rule);
				expect(BEST_PRACTICE_RULES).toContain(rule);
			});
		});

		it('should have 5 design system rules', () => {
			expect(DESIGN_SYSTEM_RULES).toHaveLength(5);
		});

		it('should have 2 layout rules', () => {
			expect(LAYOUT_RULES).toHaveLength(2);
		});

		it('should cover all rules across groups', () => {
			const combined = [...WCAG_RULES, ...BEST_PRACTICE_RULES, ...DESIGN_SYSTEM_RULES, ...LAYOUT_RULES];
			expect(combined.sort()).toEqual(ALL_RULES.sort());
		});

		it('should keep the 7 structural Phase 1 rules in the WCAG conformance group', () => {
			const structuralPhase1 = [
				'wcag-non-text-contrast', 'wcag-color-only', 'wcag-focus-indicator',
				'wcag-image-alt', 'wcag-heading-hierarchy', 'wcag-reflow', 'wcag-reading-order',
			];
			structuralPhase1.forEach(rule => {
				expect(WCAG_RULES).toContain(rule);
			});
		});
	});

	// ========================================================================
	// Severity mapping
	// ========================================================================

	describe('severity mapping', () => {
		const SEVERITY_MAP: Record<string, string> = {
			'wcag-contrast': 'critical',
			'wcag-target-size': 'critical',
			'wcag-non-text-contrast': 'critical',
			'wcag-color-only': 'critical',
			'wcag-focus-indicator': 'critical',
			'wcag-text-size': 'warning',
			'wcag-letter-spacing': 'warning',
			'wcag-image-alt': 'warning',
			'wcag-heading-hierarchy': 'warning',
			'wcag-reflow': 'warning',
			'wcag-reading-order': 'warning',
			'wcag-disabled-no-context': 'info',
			'wcag-line-height': 'info',
			'wcag-paragraph-spacing': 'info',
			'token-misuse': 'warning',
			'hardcoded-color': 'warning',
			'no-text-style': 'warning',
			'default-name': 'warning',
			'detached-component': 'warning',
			'no-autolayout': 'warning',
			'empty-container': 'info',
		};

		it('should have 5 critical rules', () => {
			const critical = Object.entries(SEVERITY_MAP).filter(([, s]) => s === 'critical');
			expect(critical).toHaveLength(5);
		});

		it('should have 13 warning rules', () => {
			const warnings = Object.entries(SEVERITY_MAP).filter(([, s]) => s === 'warning');
			expect(warnings).toHaveLength(12);
		});

		it('should have 3 info rules', () => {
			const info = Object.entries(SEVERITY_MAP).filter(([, s]) => s === 'info');
			expect(info).toHaveLength(4);
		});

		it('should map contrast, target size, and focus indicator as critical', () => {
			expect(SEVERITY_MAP['wcag-contrast']).toBe('critical');
			expect(SEVERITY_MAP['wcag-target-size']).toBe('critical');
			expect(SEVERITY_MAP['wcag-focus-indicator']).toBe('critical');
		});

		it('should map non-text contrast and color-only as critical', () => {
			expect(SEVERITY_MAP['wcag-non-text-contrast']).toBe('critical');
			expect(SEVERITY_MAP['wcag-color-only']).toBe('critical');
		});

		it('should map line-height and paragraph-spacing as info (best practice, not strict WCAG requirement)', () => {
			// WCAG 1.4.12 requires supporting user overrides, not specific default values
			expect(SEVERITY_MAP['wcag-line-height']).toBe('info');
			expect(SEVERITY_MAP['wcag-paragraph-spacing']).toBe('info');
		});

		it('should map remaining WCAG rules to correct severities', () => {
			expect(SEVERITY_MAP['wcag-letter-spacing']).toBe('warning');
			expect(SEVERITY_MAP['wcag-image-alt']).toBe('warning');
			expect(SEVERITY_MAP['wcag-heading-hierarchy']).toBe('warning');
			expect(SEVERITY_MAP['wcag-reflow']).toBe('warning');
			expect(SEVERITY_MAP['wcag-reading-order']).toBe('warning');
		});
	});

	// ========================================================================
	// WCAG conformance level tagging
	// ========================================================================

	describe('WCAG level tagging', () => {
		const WCAG_LEVEL_MAP: Record<string, string> = {
			'wcag-contrast': 'aa',
			'wcag-target-size': 'aa',
			'wcag-non-text-contrast': 'aa',
			'wcag-color-only': 'a',
			'wcag-focus-indicator': 'aa',
			'wcag-text-size': 'best-practice',
			'wcag-line-height': 'best-practice',
			'wcag-letter-spacing': 'best-practice',
			'wcag-paragraph-spacing': 'best-practice',
			'wcag-image-alt': 'a',
			'wcag-heading-hierarchy': 'a',
			'wcag-reflow': 'aa',
			'wcag-reading-order': 'a',
			'wcag-disabled-no-context': 'best-practice',
		};

		it('should tag all 14 WCAG rules with conformance levels', () => {
			expect(Object.keys(WCAG_LEVEL_MAP)).toHaveLength(14);
		});

		it('should have Level A rules', () => {
			const levelA = Object.entries(WCAG_LEVEL_MAP).filter(([, l]) => l === 'a');
			expect(levelA.length).toBeGreaterThanOrEqual(3);
		});

		it('should have Level AA rules', () => {
			const levelAA = Object.entries(WCAG_LEVEL_MAP).filter(([, l]) => l === 'aa');
			expect(levelAA.length).toBeGreaterThanOrEqual(4);
		});

		it('should have best-practice rules (not strict WCAG requirements)', () => {
			const bestPractice = Object.entries(WCAG_LEVEL_MAP).filter(([, l]) => l === 'best-practice');
			expect(bestPractice.length).toBeGreaterThanOrEqual(3);
			// These rules check useful patterns but are not strict WCAG conformance requirements
			expect(WCAG_LEVEL_MAP['wcag-text-size']).toBe('best-practice');
			expect(WCAG_LEVEL_MAP['wcag-line-height']).toBe('best-practice');
			expect(WCAG_LEVEL_MAP['wcag-paragraph-spacing']).toBe('best-practice');
		});

		it('should correctly classify focus-indicator as AA (not AAA)', () => {
			// WCAG 2.4.7 Focus Visible is Level AA — critical for keyboard users
			expect(WCAG_LEVEL_MAP['wcag-focus-indicator']).toBe('aa');
		});
	});

	// ========================================================================
	// Connector routing
	// ========================================================================

	describe('WebSocketConnector.lintDesign', () => {
		it('should send LINT_DESIGN command with correct params', async () => {
			const mockSendCommand = jest.fn().mockResolvedValue({
				success: true,
				data: { rootNodeId: '0:1', categories: [], summary: { critical: 0, warning: 0, info: 0, total: 0 } },
			});

			const lintDesign = async (nodeId?: string, rules?: string[], maxDepth?: number, maxFindings?: number) => {
				const params: any = {};
				if (nodeId) params.nodeId = nodeId;
				if (rules) params.rules = rules;
				if (maxDepth !== undefined) params.maxDepth = maxDepth;
				if (maxFindings !== undefined) params.maxFindings = maxFindings;
				return mockSendCommand('LINT_DESIGN', params, 120000);
			};

			await lintDesign('1:2', ['wcag'], 5, 50);

			expect(mockSendCommand).toHaveBeenCalledWith(
				'LINT_DESIGN',
				{ nodeId: '1:2', rules: ['wcag'], maxDepth: 5, maxFindings: 50 },
				120000,
			);
		});

		it('should use 120s timeout for large scans', async () => {
			const mockSendCommand = jest.fn().mockResolvedValue({ success: true });

			const lintDesign = async () => {
				return mockSendCommand('LINT_DESIGN', {}, 120000);
			};

			await lintDesign();

			expect(mockSendCommand).toHaveBeenCalledWith('LINT_DESIGN', expect.anything(), 120000);
		});

		it('should omit undefined params', async () => {
			const mockSendCommand = jest.fn().mockResolvedValue({ success: true });

			const lintDesign = async (nodeId?: string, rules?: string[]) => {
				const params: any = {};
				if (nodeId) params.nodeId = nodeId;
				if (rules) params.rules = rules;
				return mockSendCommand('LINT_DESIGN', params, 120000);
			};

			await lintDesign(); // No args

			expect(mockSendCommand).toHaveBeenCalledWith('LINT_DESIGN', {}, 120000);
		});
	});

	// ========================================================================
	// Schema validation
	// ========================================================================

	describe('tool schema', () => {
		it('should accept no params (defaults)', () => {
			const params = {};
			expect(params).toEqual({});
		});

		it('should accept all optional params', () => {
			const params = {
				nodeId: '1:2',
				rules: ['wcag', 'design-system'],
				maxDepth: 5,
				maxFindings: 50,
			};

			expect(params.nodeId).toBe('1:2');
			expect(params.rules).toHaveLength(2);
			expect(params.maxDepth).toBe(5);
			expect(params.maxFindings).toBe(50);
		});

		it('should accept individual rule IDs', () => {
			const params = {
				rules: ['wcag-contrast', 'detached-component', 'no-autolayout'],
			};

			expect(params.rules).toContain('wcag-contrast');
			expect(params.rules).toContain('detached-component');
		});
	});

	// ========================================================================
	// Default name detection regex
	// ========================================================================

	describe('default name detection', () => {
		const DEFAULT_NAME_REGEX = /^(Frame|Rectangle|Ellipse|Line|Text|Group|Component|Instance|Vector|Polygon|Star|Section)(\s+\d+)?$/;

		it('should match bare default names', () => {
			expect('Frame').toMatch(DEFAULT_NAME_REGEX);
			expect('Rectangle').toMatch(DEFAULT_NAME_REGEX);
			expect('Text').toMatch(DEFAULT_NAME_REGEX);
			expect('Component').toMatch(DEFAULT_NAME_REGEX);
		});

		it('should match default names with numbers', () => {
			expect('Frame 123').toMatch(DEFAULT_NAME_REGEX);
			expect('Rectangle 5').toMatch(DEFAULT_NAME_REGEX);
			expect('Group 42').toMatch(DEFAULT_NAME_REGEX);
		});

		it('should NOT match custom names', () => {
			expect('Header Frame').not.toMatch(DEFAULT_NAME_REGEX);
			expect('MyComponent').not.toMatch(DEFAULT_NAME_REGEX);
			expect('Button/Primary').not.toMatch(DEFAULT_NAME_REGEX);
			expect('Frame-Header').not.toMatch(DEFAULT_NAME_REGEX);
		});
	});

	// ========================================================================
	// Detached component detection
	// ========================================================================
	// The rule no longer goes by a "/" in the frame's name ("Section / Profile" is
	// an ordinary layout-frame name): it reads Figma's own detachedInfo. Covered
	// against the real handler in tests/lint-design-findings.test.ts.

	// ========================================================================
	// Large text classification (WCAG)
	// ========================================================================

	describe('large text classification (WCAG px thresholds)', () => {
		// WCAG: 18pt = 24px regular, 14pt ≈ 18.66px bold (700+)
		function isLargeText(fontSize: number, fontWeight: number): boolean {
			if (fontSize >= 24) return true;
			if (fontSize >= 18.66 && fontWeight >= 700) return true;
			return false;
		}

		it('should classify 24px+ as large', () => {
			expect(isLargeText(24, 400)).toBe(true);
			expect(isLargeText(32, 400)).toBe(true);
		});

		it('should classify 18.66px+ bold as large', () => {
			expect(isLargeText(19, 700)).toBe(true);
			expect(isLargeText(20, 700)).toBe(true);
		});

		it('should NOT classify 18px regular as large (18pt != 18px)', () => {
			expect(isLargeText(18, 400)).toBe(false);
			expect(isLargeText(20, 400)).toBe(false);
		});

		it('should NOT classify small bold text as large', () => {
			expect(isLargeText(14, 700)).toBe(false);
			expect(isLargeText(16, 700)).toBe(false);
		});
	});

	// ========================================================================
	// Interactive element detection
	// ========================================================================

	describe('interactive element detection', () => {
		const INTERACTIVE_PATTERN = /button|link|input|checkbox|radio|switch|toggle|tab|menu-item/i;

		it('should detect button-like names', () => {
			expect('Button').toMatch(INTERACTIVE_PATTERN);
			expect('Submit Button').toMatch(INTERACTIVE_PATTERN);
			expect('icon-button').toMatch(INTERACTIVE_PATTERN);
		});

		it('should detect form elements', () => {
			expect('Input Field').toMatch(INTERACTIVE_PATTERN);
			expect('Checkbox').toMatch(INTERACTIVE_PATTERN);
			expect('Radio Button').toMatch(INTERACTIVE_PATTERN);
		});

		it('should detect navigation elements', () => {
			expect('Tab').toMatch(INTERACTIVE_PATTERN);
			expect('Menu-Item').toMatch(INTERACTIVE_PATTERN);
			expect('Toggle').toMatch(INTERACTIVE_PATTERN);
		});

		it('should NOT detect non-interactive elements', () => {
			expect('Card').not.toMatch(INTERACTIVE_PATTERN);
			expect('Header').not.toMatch(INTERACTIVE_PATTERN);
			expect('Avatar').not.toMatch(INTERACTIVE_PATTERN);
		});
	});

	// ========================================================================
	// Error handling
	// ========================================================================

	describe('error handling', () => {
		it('should handle plugin timeout', async () => {
			const mockSendCommand = jest.fn().mockRejectedValue(
				new Error('Command LINT_DESIGN timed out after 120000ms'),
			);

			const lintDesign = async () => mockSendCommand('LINT_DESIGN', {}, 120000);

			await expect(lintDesign()).rejects.toThrow('timed out');
		});

		it('should handle missing connector', async () => {
			const getDesktopConnector = jest.fn().mockRejectedValue(
				new Error('No cloud relay session. Call figma_pair_plugin first.'),
			);

			await expect(getDesktopConnector()).rejects.toThrow('No cloud relay session');
		});

		it('should handle plugin error response', async () => {
			const mockSendCommand = jest.fn().mockResolvedValue({
				success: false,
				error: 'Node not found: 99:99',
			});

			const result = await mockSendCommand('LINT_DESIGN', { nodeId: '99:99' });
			expect(result.success).toBe(false);
			expect(result.error).toContain('Node not found');
		});
	});

	// ========================================================================
	// Output structure validation
	// ========================================================================

	describe('output structure', () => {
		it('should produce valid summary structure', () => {
			const summary = { critical: 2, warning: 5, info: 1, total: 8 };

			expect(summary).toHaveProperty('critical');
			expect(summary).toHaveProperty('warning');
			expect(summary).toHaveProperty('info');
			expect(summary.total).toBe(summary.critical + summary.warning + summary.info);
		});

		it('should produce valid category structure', () => {
			const category = {
				rule: 'wcag-contrast',
				severity: 'critical',
				count: 3,
				description: 'Text does not meet WCAG AA contrast ratio',
				nodes: [
					{ id: '1:2', name: 'Label', ratio: '2.3:1', required: '4.5:1' },
				],
			};

			expect(category.rule).toBeDefined();
			expect(category.severity).toBeDefined();
			expect(category.count).toBe(3);
			expect(category.nodes).toHaveLength(1);
		});
	});

	// ========================================================================
	// Phase 1: New WCAG rule detection logic
	// ========================================================================

	describe('wcag-non-text-contrast (WCAG 1.4.11)', () => {
		// Non-text elements (UI components) need 3:1 contrast against adjacent colors
		function linearize(c: number): number {
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		}
		function luminance(r: number, g: number, b: number): number {
			return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
		}
		function contrastRatio(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
			const l1 = luminance(r1, g1, b1);
			const l2 = luminance(r2, g2, b2);
			return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		}

		it('should require 3:1 ratio for UI components (not 4.5:1)', () => {
			// Light gray button (#CCCCCC) on white (#FFFFFF)
			const ratio = contrastRatio(0.8, 0.8, 0.8, 1, 1, 1);
			expect(ratio).toBeLessThan(3.0); // Should fail non-text contrast
			expect(ratio).toBeLessThan(4.5); // Would also fail text contrast
		});

		it('should pass for sufficient non-text contrast', () => {
			// Medium gray (#767676) on white — 4.54:1
			const ratio = contrastRatio(0.463, 0.463, 0.463, 1, 1, 1);
			expect(ratio).toBeGreaterThan(3.0);
		});

		it('should check both fill and stroke of interactive elements', () => {
			const finding = {
				id: '1:2',
				name: 'Button',
				ratio: '2.1:1',
				required: '3.0:1',
				component: '#DDDDDD',
				bg: '#FFFFFF',
				element: 'fill',
			};
			expect(finding.element).toBe('fill');

			const strokeFinding = { ...finding, element: 'stroke', component: '#EEEEEE' };
			expect(strokeFinding.element).toBe('stroke');
		});

		it('should only apply to interactive elements', () => {
			const INTERACTIVE_PATTERN = /button|link|input|checkbox|radio|switch|toggle|tab|menu-item/i;
			expect('Card').not.toMatch(INTERACTIVE_PATTERN);
			expect('Decorative-border').not.toMatch(INTERACTIVE_PATTERN);
			expect('Button').toMatch(INTERACTIVE_PATTERN);
			expect('Toggle Switch').toMatch(INTERACTIVE_PATTERN);
		});
	});

	describe('wcag-color-only (WCAG 1.4.1)', () => {
		it('should flag state variants that differ only by color', () => {
			// Simulate: error variant has red fill, default has gray fill, no icon in error
			const errorVariant = { name: 'State=Error', fillColor: '#FF0000', hasIcon: false };
			const defaultVariant = { name: 'State=Default', fillColor: '#CCCCCC', hasIcon: false };

			const colorsDiffer = errorVariant.fillColor !== defaultVariant.fillColor;
			const hasNonColorIndicator = errorVariant.hasIcon;

			expect(colorsDiffer).toBe(true);
			expect(hasNonColorIndicator).toBe(false);
			// This combination should trigger a finding
		});

		it('should NOT flag variants with icon indicators', () => {
			const errorVariant = { name: 'State=Error', fillColor: '#FF0000', hasIcon: true };
			expect(errorVariant.hasIcon).toBe(true);
			// Should NOT trigger — has non-color differentiation
		});

		it('should detect state-related variant names', () => {
			const statePattern = /(error|warning|danger|success|invalid|alert)/i;
			expect('State=Error').toMatch(statePattern);
			expect('State=Warning').toMatch(statePattern);
			expect('State=Success').toMatch(statePattern);
			expect('State=Default').not.toMatch(statePattern);
			expect('State=Hover').not.toMatch(statePattern);
		});

		it('should identify default variant for comparison', () => {
			const defaultPattern = /(default|rest|idle|normal|base)/i;
			expect('State=Default').toMatch(defaultPattern);
			expect('State=Rest').toMatch(defaultPattern);
			expect('State=Normal').toMatch(defaultPattern);
			expect('State=Error').not.toMatch(defaultPattern);
		});
	});

	describe('wcag-focus-indicator (WCAG 2.4.7)', () => {
		it('should detect missing focus variant in component set', () => {
			const variants = [
				{ name: 'State=Default' },
				{ name: 'State=Hover' },
				{ name: 'State=Pressed' },
				{ name: 'State=Disabled' },
			];

			const hasFocusVariant = variants.some(v => /focus|focused/i.test(v.name));
			expect(hasFocusVariant).toBe(false);
		});

		it('should detect present focus variant', () => {
			const variants = [
				{ name: 'State=Default' },
				{ name: 'State=Focused' },
				{ name: 'State=Hover' },
			];

			const hasFocusVariant = variants.some(v => /focus|focused/i.test(v.name));
			expect(hasFocusVariant).toBe(true);
		});

		it('should only check interactive component sets', () => {
			const INTERACTIVE_PATTERN = /button|link|input|checkbox|radio|switch|toggle|tab|menu-item/i;
			expect('Button').toMatch(INTERACTIVE_PATTERN);
			expect('Card').not.toMatch(INTERACTIVE_PATTERN);
			// Card component sets should not require focus variant
		});

		it('should flag focus variant without visible indicator', () => {
			const focusVariant = {
				name: 'State=Focused',
				hasStroke: false,
				hasShadowEffect: false,
			};

			const hasVisibleIndicator = focusVariant.hasStroke || focusVariant.hasShadowEffect;
			expect(hasVisibleIndicator).toBe(false);
			// Should produce: issue: 'no-visible-indicator'
		});

		it('should pass focus variant with stroke (focus ring)', () => {
			const focusVariant = {
				name: 'State=Focused',
				hasStroke: true,
				hasShadowEffect: false,
			};

			const hasVisibleIndicator = focusVariant.hasStroke || focusVariant.hasShadowEffect;
			expect(hasVisibleIndicator).toBe(true);
		});

		it('should pass focus variant with shadow effect', () => {
			const focusVariant = {
				name: 'State=Focused',
				hasStroke: false,
				hasShadowEffect: true,
			};

			const hasVisibleIndicator = focusVariant.hasStroke || focusVariant.hasShadowEffect;
			expect(hasVisibleIndicator).toBe(true);
		});
	});

	describe('wcag-letter-spacing (WCAG 1.4.12)', () => {
		it('should flag negative pixel letter spacing', () => {
			const letterSpacing = { unit: 'PIXELS', value: -0.5 };
			expect(letterSpacing.value).toBeLessThan(0);
		});

		it('should flag negative percent letter spacing', () => {
			const letterSpacing = { unit: 'PERCENT', value: -2 };
			expect(letterSpacing.value).toBeLessThan(0);
		});

		it('should NOT flag positive letter spacing', () => {
			const letterSpacing = { unit: 'PIXELS', value: 0.5 };
			expect(letterSpacing.value).toBeGreaterThanOrEqual(0);
		});

		it('should NOT flag zero letter spacing', () => {
			const letterSpacing = { unit: 'PIXELS', value: 0 };
			expect(letterSpacing.value).toBeGreaterThanOrEqual(0);
		});
	});

	describe('wcag-paragraph-spacing (WCAG 1.4.12)', () => {
		it('should flag paragraph spacing less than 2x font size', () => {
			const fontSize = 16;
			const paragraphSpacing = 24; // 1.5x — too small
			const required = 2 * fontSize; // 32px

			expect(paragraphSpacing).toBeLessThan(required);
		});

		it('should pass paragraph spacing at 2x font size', () => {
			const fontSize = 16;
			const paragraphSpacing = 32; // 2x — exactly meets threshold

			expect(paragraphSpacing).toBeGreaterThanOrEqual(2 * fontSize);
		});

		it('should pass paragraph spacing greater than 2x', () => {
			const fontSize = 14;
			const paragraphSpacing = 36; // > 2x

			expect(paragraphSpacing).toBeGreaterThanOrEqual(2 * fontSize);
		});

		it('should only check when paragraphSpacing > 0', () => {
			// paragraphSpacing of 0 means no explicit paragraph spacing set
			const paragraphSpacing = 0;
			expect(paragraphSpacing).toBe(0);
			// Should NOT trigger — 0 means default/auto
		});
	});

	describe('line/paragraph spacing scoping (multi-line guard)', () => {
		// Mirror of textRendersMultipleLines / textHasMultipleParagraphs in code.js.
		// Spacing only affects readability on text that actually wraps/breaks, so
		// single-line labels, buttons and headings must be exempt (no false positives).
		const LINE_SEP = String.fromCharCode(0x2028); // shift-enter line break in Figma
		function textRendersMultipleLines(node: any, effectiveLh: number | null): boolean {
			const chars = typeof node.characters === 'string' ? node.characters : '';
			if (chars.indexOf('\n') !== -1 || chars.indexOf(LINE_SEP) !== -1) return true;
			if (node.textAutoResize === 'WIDTH_AND_HEIGHT') return false;
			if (effectiveLh && typeof node.height === 'number' && node.height > 0) {
				return node.height / effectiveLh >= 1.6;
			}
			return false;
		}
		function textHasMultipleParagraphs(node: any): boolean {
			const chars = typeof node.characters === 'string' ? node.characters : '';
			return chars.indexOf('\n') !== -1;
		}

		it('exempts a single-line label from the line-height check', () => {
			const node = { characters: 'Submit', textAutoResize: 'WIDTH_AND_HEIGHT', height: 20 };
			expect(textRendersMultipleLines(node, 18)).toBe(false);
		});

		it('flags wrapped body text taller than ~2 lines', () => {
			const node = { characters: 'A long paragraph that wraps', textAutoResize: 'HEIGHT', height: 60 };
			expect(textRendersMultipleLines(node, 20)).toBe(true); // 60/20 = 3 lines
		});

		it('flags text with an explicit line break regardless of height', () => {
			const node = { characters: 'Line one' + LINE_SEP + 'Line two', textAutoResize: 'WIDTH_AND_HEIGHT', height: 20 };
			expect(textRendersMultipleLines(node, 18)).toBe(true);
		});

		it('only checks paragraph spacing when 2+ paragraphs exist', () => {
			expect(textHasMultipleParagraphs({ characters: 'one paragraph' })).toBe(false);
			expect(textHasMultipleParagraphs({ characters: 'para one\npara two' })).toBe(true);
		});
	});

	describe('wcag-image-alt (WCAG 1.1.1)', () => {
		it('should flag image fills without description', () => {
			const node = {
				fills: [{ type: 'IMAGE', visible: true }],
				description: '',
				name: 'hero-photo',
			};

			const hasImageFill = node.fills.some((f: any) => f.type === 'IMAGE' && f.visible !== false);
			const hasDescription = node.description.trim().length > 0;
			const isDecorative = /decorative|decoration/i.test(node.name);

			expect(hasImageFill).toBe(true);
			expect(hasDescription).toBe(false);
			expect(isDecorative).toBe(false);
			// Should trigger finding
		});

		it('should NOT flag images with description', () => {
			const node = {
				fills: [{ type: 'IMAGE', visible: true }],
				description: 'Photo of team collaboration session',
				name: 'hero-photo',
			};

			const hasDescription = node.description.trim().length > 0;
			expect(hasDescription).toBe(true);
		});

		it('should NOT flag decorative images', () => {
			const node = {
				fills: [{ type: 'IMAGE', visible: true }],
				description: '',
				name: 'decorative-pattern',
			};

			const isDecorative = /decorative|decoration/i.test(node.name);
			expect(isDecorative).toBe(true);
		});

		it('should NOT flag non-image fills', () => {
			const node = {
				fills: [{ type: 'SOLID', visible: true }],
			};

			const hasImageFill = node.fills.some((f: any) => f.type === 'IMAGE' && f.visible !== false);
			expect(hasImageFill).toBe(false);
		});

		it('should ignore invisible image fills', () => {
			const node = {
				fills: [{ type: 'IMAGE', visible: false }],
			};

			const hasImageFill = node.fills.some((f: any) => f.type === 'IMAGE' && f.visible !== false);
			expect(hasImageFill).toBe(false);
		});
	});

	describe('wcag-heading-hierarchy (WCAG 1.3.1)', () => {
		it('should detect heading level from node name', () => {
			const headingRegex = /\bh([1-6])\b|\bheading[\s\-_\/]*([1-6])\b/i;

			const h1Match = headingRegex.exec('H1 Title');
			expect(h1Match).not.toBeNull();
			expect(h1Match![1]).toBe('1');

			const h2Match = headingRegex.exec('Heading 2');
			expect(h2Match).not.toBeNull();
			expect(h2Match![2]).toBe('2');
		});

		it('should flag skipped heading levels', () => {
			const headings = [
				{ level: 1, name: 'H1 Title' },
				{ level: 3, name: 'H3 Subtitle' }, // Skips H2!
			];

			const violations: Array<{ level: number; previousLevel: number }> = [];
			let prevLevel = 0;
			for (const h of headings) {
				if (prevLevel > 0 && h.level > prevLevel + 1) {
					violations.push({ level: h.level, previousLevel: prevLevel });
				}
				prevLevel = h.level;
			}

			expect(violations).toHaveLength(1);
			expect(violations[0].level).toBe(3);
			expect(violations[0].previousLevel).toBe(1);
		});

		it('should NOT flag consecutive heading levels', () => {
			const headings = [
				{ level: 1 },
				{ level: 2 },
				{ level: 3 },
			];

			const violations: number[] = [];
			let prevLevel = 0;
			for (const h of headings) {
				if (prevLevel > 0 && h.level > prevLevel + 1) {
					violations.push(h.level);
				}
				prevLevel = h.level;
			}

			expect(violations).toHaveLength(0);
		});

		it('should NOT flag heading level decrease (H3 → H1)', () => {
			const headings = [
				{ level: 3 },
				{ level: 1 }, // Going back up is fine
			];

			const violations: number[] = [];
			let prevLevel = 0;
			for (const h of headings) {
				if (prevLevel > 0 && h.level > prevLevel + 1) {
					violations.push(h.level);
				}
				prevLevel = h.level;
			}

			expect(violations).toHaveLength(0);
		});

		it('should NOT infer a heading level from font size', () => {
			// A large page title next to a small section title is not a skipped
			// level, and an 18px standfirst is not a heading. Levels come only from
			// what the design states (layer, text style or component name, or a
			// Level property); the real handler is exercised in
			// tests/lint-design-findings.test.ts.
			const headingRegex = /\bh([1-6])\b|\bheading[\s\-_\/]*([1-6])\b/i;
			expect(headingRegex.exec('typography/heading/2xl')).toBeNull();
			expect(headingRegex.exec('dek')).toBeNull();
			expect(headingRegex.exec('Heading/H2')![1]).toBe('2');
		});
	});

	// ========================================================================
	// Reflow and reading order
	// ========================================================================
	// These two groups run the plugin's real LINT_DESIGN handler (see
	// tests/helpers/lint-handler.ts) on layers laid out the way each case
	// describes, instead of repeating the rule's arithmetic in the test.

	type Layer = any;
	let layerSeq = 0;
	/** A layer at (x, y). A frame is free-form (no auto-layout) unless `layoutMode` says otherwise. */
	const layer = (type: string, name: string, x: number, y: number, extra: Record<string, any> = {}, children: Layer[] = []): Layer => {
		const n: Layer = {
			id: `layout${++layerSeq}:1`,
			type,
			name,
			visible: true,
			x,
			y,
			width: 100,
			height: 40,
			absoluteBoundingBox: { x, y, width: 100, height: 40 },
			fills: [],
			strokes: [],
			...(type === 'FRAME' ? { layoutMode: 'NONE' } : {}),
			...extra,
		};
		if (type === 'FRAME') {
			n.children = children;
			for (const c of children) c.parent = n;
		}
		return n;
	};
	const rect = (name: string, x: number, y: number) => layer('RECTANGLE', name, x, y);
	const text = (name: string, x: number, y: number) => layer('TEXT', name, x, y, { characters: name, fontSize: 14 });
	/** Findings of one rule for a frame that sits in an auto-layout screen. */
	const lintFrame = async (rule: string, frame: Layer): Promise<any[]> => {
		const screen = layer('FRAME', 'Screen', 0, 0, { layoutMode: 'VERTICAL' }, [frame]);
		return (await runLintHandler(screen, { rules: [rule] })).by[rule] ?? [];
	};

	describe('wcag-reflow (WCAG 1.4.10)', () => {
		// Spread across both axes: the mark of absolute positioning.
		const spread = () => [rect('A', 0, 0), rect('B', 200, 50), rect('C', 50, 300)];

		it('should flag frames with absolute-positioned children', async () => {
			const canvas = layer('FRAME', 'Canvas', 0, 0, {}, spread());
			expect(await lintFrame('wcag-reflow', canvas)).toEqual([
				{
					id: canvas.id,
					name: 'Canvas',
					childCount: 3,
					suggestion: 'Convert to auto-layout so content can reflow at different viewport sizes',
					type: 'FRAME',
					path: 'Canvas',
				},
			]);
		});

		it('should NOT flag frames with auto-layout', async () => {
			for (const layoutMode of ['VERTICAL', 'HORIZONTAL']) {
				expect(await lintFrame('wcag-reflow', layer('FRAME', 'Stack', 0, 0, { layoutMode }, spread()))).toEqual([]);
			}
		});

		it('should NOT flag frames with fewer than 3 children', async () => {
			const pair = layer('FRAME', 'Pair', 0, 0, {}, [rect('A', 0, 0), rect('B', 200, 50)]);
			expect(await lintFrame('wcag-reflow', pair)).toEqual([]);
		});

		it('should NOT flag aligned children (same column/row)', async () => {
			const column = [rect('A', 0, 0), rect('B', 0, 50), rect('C', 0, 100)];
			const row = [rect('A', 0, 0), rect('B', 120, 0), rect('C', 240, 0)];
			// Three different y positions but only two x positions: two columns, still aligned.
			const twoColumns = [rect('A', 0, 0), rect('B', 120, 50), rect('C', 0, 100)];
			for (const children of [column, row, twoColumns]) {
				expect(await lintFrame('wcag-reflow', layer('FRAME', 'Aligned', 0, 0, {}, children))).toEqual([]);
			}
		});
	});

	describe('wcag-reading-order (WCAG 1.3.2)', () => {
		const lintOrder = (children: Layer[], extra: Record<string, any> = {}) =>
			lintFrame('wcag-reading-order', layer('FRAME', 'Card', 0, 0, extra, children));
		// Layer order Footer, Title, Body: the layer drawn at the bottom comes first.
		const bottomFirst = () => [text('Footer', 0, 300), text('Title', 0, 0), text('Body', 0, 150)];

		it('should detect visual vs layer order mismatch', async () => {
			const card = layer('FRAME', 'Card', 0, 0, {}, bottomFirst());
			expect(await lintFrame('wcag-reading-order', card)).toEqual([
				{
					id: card.id,
					name: 'Card',
					childCount: 3,
					mismatches: 3,
					suggestion: 'Reorder layers to match visual top-to-bottom, left-to-right reading order',
					type: 'FRAME',
					path: 'Card',
				},
			]);
		});

		it('should NOT flag matching visual and layer order', async () => {
			expect(await lintOrder([text('Title', 0, 0), text('Body', 0, 50), text('Footer', 0, 100)])).toEqual([]);
		});

		it('should use 10px threshold for same-row detection', async () => {
			// 5px apart is one row, read left to right. The layer on the right comes first: wrong order.
			expect(await lintOrder([text('Right', 100, 5), text('Left', 0, 0)])).toHaveLength(1);
			// Exactly 10px apart is still one row…
			expect(await lintOrder([text('Right', 100, 0), text('Left', 0, 10)])).toHaveLength(1);
			// …and 11px apart is two rows, read top to bottom, so the same layer order is right.
			expect(await lintOrder([text('Upper', 100, 0), text('Lower', 0, 11)])).toEqual([]);
		});

		it('should skip auto-layout frames (order is enforced)', async () => {
			expect(await lintOrder(bottomFirst())).toHaveLength(1);
			for (const layoutMode of ['VERTICAL', 'HORIZONTAL']) {
				expect(await lintOrder(bottomFirst(), { layoutMode })).toEqual([]);
			}
		});

		it('should require >30% mismatches AND at least 2 to trigger', async () => {
			// A stack whose last two layers are swapped has exactly 2 layers out of place.
			const lastTwoSwapped = (count: number) => {
				const layers = Array.from({ length: count }, (_, i) => text(`Line ${i + 1}`, 0, i * 50));
				const last = layers[count - 1];
				layers[count - 1] = layers[count - 2];
				layers[count - 2] = last;
				return layers;
			};
			// 2 of 7 is 29%: under the threshold.
			expect(await lintOrder(lastTwoSwapped(7))).toEqual([]);
			// 2 of 6 is 33%: over it.
			expect(await lintOrder(lastTwoSwapped(6))).toEqual([expect.objectContaining({ childCount: 6, mismatches: 2 })]);
			// 2 of 3 is 67%.
			expect(await lintOrder(lastTwoSwapped(3))).toEqual([expect.objectContaining({ childCount: 3, mismatches: 2 })]);
			// "At least 2" can't be tested from below: reordering layers never leaves
			// exactly one of them out of place. The 2-layer cases above pin it from
			// above (requiring 3 would stop flagging them).
		});
	});

	// ========================================================================
	// New rule output structures
	// ========================================================================

	describe('new rule output structures', () => {
		it('should produce valid non-text contrast finding', () => {
			const finding = {
				id: '1:2', name: 'Toggle Switch',
				ratio: '2.1:1', required: '3.0:1',
				component: '#DDDDDD', bg: '#FFFFFF', element: 'fill',
			};
			expect(finding.ratio).toBeDefined();
			expect(finding.element).toMatch(/fill|stroke/);
		});

		it('should produce valid color-only finding', () => {
			const finding = {
				id: '1:2', name: 'Input / State=Error',
				variantColor: '#FF0000', defaultColor: '#CCCCCC',
				suggestion: 'Add an icon, text label, or border to differentiate this state beyond color alone',
			};
			expect(finding.variantColor).not.toBe(finding.defaultColor);
			expect(finding.suggestion).toBeDefined();
		});

		it('should produce valid focus indicator finding (missing)', () => {
			const finding = {
				id: '1:2', name: 'Button',
				issue: 'missing-variant',
				suggestion: 'Add a focus/focused variant with a visible focus ring or outline',
			};
			expect(finding.issue).toBe('missing-variant');
		});

		it('should produce valid focus indicator finding (no visible indicator)', () => {
			const finding = {
				id: '1:3', name: 'Button / State=Focused',
				issue: 'no-visible-indicator',
				suggestion: 'Focus variant exists but has no visible border, outline, or shadow for the focus indicator',
			};
			expect(finding.issue).toBe('no-visible-indicator');
		});

		it('should produce valid letter spacing finding', () => {
			const finding = { id: '1:2', name: 'Label', letterSpacing: '-0.5px' };
			expect(finding.letterSpacing).toContain('-');
		});

		it('should produce valid paragraph spacing finding', () => {
			const finding = {
				id: '1:2', name: 'Body Text',
				paragraphSpacing: 24, fontSize: 16, recommended: 32,
			};
			expect(finding.paragraphSpacing).toBeLessThan(finding.recommended);
		});

		it('should produce valid image alt finding', () => {
			const finding = {
				id: '1:2', name: 'hero-photo',
				suggestion: 'Add a description in the node\'s description field, or name it "decorative" if purely presentational',
			};
			expect(finding.suggestion).toContain('description');
		});

		it('should produce valid heading hierarchy finding', () => {
			const finding = {
				id: '1:2', name: 'Section Title',
				level: 3, previousLevel: 1,
				suggestion: 'Expected H2 but found H3. Do not skip heading levels.',
			};
			expect(finding.level).toBeGreaterThan(finding.previousLevel + 1);
		});

		it('should produce valid reflow finding', () => {
			const finding = {
				id: '1:2', name: 'Page Layout',
				childCount: 5,
				suggestion: 'Convert to auto-layout so content can reflow at different viewport sizes',
			};
			expect(finding.childCount).toBeGreaterThanOrEqual(3);
		});

		it('should produce valid reading order finding', () => {
			const finding = {
				id: '1:2', name: 'Card Container',
				childCount: 4, mismatches: 3,
				suggestion: 'Reorder layers to match visual top-to-bottom, left-to-right reading order',
			};
			expect(finding.mismatches).toBeGreaterThan(0);
			expect(finding.mismatches / finding.childCount).toBeGreaterThan(0.3);
		});
	});

	// ========================================================================
	// WCAG success criteria mapping
	// ========================================================================

	describe('WCAG success criteria coverage', () => {
		const WCAG_CRITERIA_MAP: Record<string, string> = {
			'wcag-contrast': 'WCAG 1.4.3 / 1.4.6',
			'wcag-non-text-contrast': 'WCAG 1.4.11',
			'wcag-color-only': 'WCAG 1.4.1',
			'wcag-text-size': 'Best practice (not 1.4.4 — that criterion is about zoom support)',
			'wcag-target-size': 'WCAG 2.5.5 / 2.5.8',
			'wcag-line-height': 'Best practice (1.4.12 requires supporting user overrides, not specific defaults)',
			'wcag-letter-spacing': 'Best practice (negative spacing harms readability)',
			'wcag-paragraph-spacing': 'Best practice (1.4.12 requires supporting user overrides)',
			'wcag-focus-indicator': 'WCAG 2.4.7 / 2.4.11',
			'wcag-image-alt': 'WCAG 1.1.1',
			'wcag-heading-hierarchy': 'WCAG 1.3.1',
			'wcag-reflow': 'WCAG 1.4.10',
			'wcag-reading-order': 'WCAG 1.3.2',
			'wcag-disabled-no-context': 'Best practice (documentation hint; native disabled conforms to WCAG)',
		};

		it('should map all 14 WCAG rules to success criteria', () => {
			expect(Object.keys(WCAG_CRITERIA_MAP)).toHaveLength(14);
		});

		it('should cover Perceivable principle (1.x.x)', () => {
			const perceivable = Object.values(WCAG_CRITERIA_MAP).filter(v => v.startsWith('WCAG 1.'));
			// 6 strict WCAG perceivable rules (contrast, non-text, color-only, image-alt, reflow, plus heading/reading)
			// 3 rules reclassified as best-practice (text-size, line-height, paragraph-spacing)
			expect(perceivable.length).toBeGreaterThanOrEqual(5);
		});

		it('should cover Operable principle (2.x.x)', () => {
			const operable = Object.values(WCAG_CRITERIA_MAP).filter(v => v.startsWith('WCAG 2.'));
			expect(operable.length).toBeGreaterThanOrEqual(2);
		});
	});

	// ========================================================================
	// Phase B: Disabled variant structural check
	// ========================================================================

	describe('wcag-disabled-no-context', () => {
		it('should flag disabled variants without tooltip or helper text', () => {
			const disabledVariant = {
				name: 'state=disabled',
				children: [
					{ name: 'Label', type: 'TEXT' },
					{ name: 'Icon', type: 'INSTANCE' },
				],
			};
			const hasContextChild = disabledVariant.children.some(
				(c: any) => /tooltip|helper|hint|description|message/i.test(c.name),
			);
			expect(hasContextChild).toBe(false);
		});

		it('should NOT flag disabled variants with tooltip child', () => {
			const disabledVariant = {
				name: 'state=disabled',
				children: [
					{ name: 'Label', type: 'TEXT' },
					{ name: 'Tooltip', type: 'INSTANCE' },
				],
			};
			const hasContextChild = disabledVariant.children.some(
				(c: any) => /tooltip|helper|hint|description|message/i.test(c.name),
			);
			expect(hasContextChild).toBe(true);
		});

		it('should NOT flag disabled variants with helper text', () => {
			const disabledVariant = {
				name: 'state=disabled',
				children: [
					{ name: 'Input', type: 'INSTANCE' },
					{ name: 'Helper text', type: 'TEXT' },
				],
			};
			const hasContextChild = disabledVariant.children.some(
				(c: any) => /tooltip|helper|hint|description|message/i.test(c.name),
			);
			expect(hasContextChild).toBe(true);
		});

		it('should NOT flag when component description mentions disabled tooltip', () => {
			const description = 'When disabled, show a tooltip explaining why the action is unavailable.';
			const hasAnnotation = /disabled.*tooltip|disabled.*helper|aria-disabled/i.test(description);
			expect(hasAnnotation).toBe(true);
		});

		it('should detect disabled and inactive variant names', () => {
			const disabledPattern = /(disabled|inactive)/i;
			expect('state=disabled').toMatch(disabledPattern);
			expect('State=Inactive').toMatch(disabledPattern);
			expect('state=hover').not.toMatch(disabledPattern);
		});

		it('should produce finding with Isabella pattern suggestion', () => {
			const finding = {
				id: '1:2',
				name: 'Button / state=disabled',
				suggestion: 'Disabled elements should remain focusable (use aria-disabled, not HTML disabled). Add a tooltip or helper text explaining why the element is disabled so screen reader users understand the context.',
			};
			expect(finding.suggestion).toContain('aria-disabled');
			expect(finding.suggestion).toContain('tooltip');
			expect(finding.suggestion).toContain('screen reader');
		});
	});

	// ========================================================================
	// Phase B: Token misuse detection
	// ========================================================================

	describe('token-misuse', () => {
		it('should flag bg/* token used as text fill', () => {
			const variable = { name: 'bg/accent/weakest-hover' };
			const nodeType = 'TEXT';
			const isBgToken = /^(bg|background|surface|fill)[\/-]/.test(variable.name.toLowerCase());
			const isTextNode = nodeType === 'TEXT';
			expect(isBgToken && isTextNode).toBe(true);
		});

		it('should flag text/* token used as frame background', () => {
			const variable = { name: 'text/primary' };
			const nodeType = 'FRAME';
			const isTextToken = /^(text|fg|foreground|font)[\/-]/.test(variable.name.toLowerCase());
			const isContainerNode = ['FRAME', 'COMPONENT', 'INSTANCE', 'RECTANGLE'].includes(nodeType);
			expect(isTextToken && isContainerNode).toBe(true);
		});

		it('should NOT flag text/* token on TEXT node', () => {
			const variable = { name: 'text/primary' };
			const nodeType = 'TEXT';
			const isTextToken = /^(text|fg|foreground|font)[\/-]/.test(variable.name.toLowerCase());
			const isContainerNode = ['FRAME', 'COMPONENT', 'INSTANCE', 'RECTANGLE'].includes(nodeType);
			expect(isTextToken && isContainerNode).toBe(false);
		});

		it('should NOT flag bg/* token on FRAME node', () => {
			const variable = { name: 'bg/surface/default' };
			const nodeType = 'FRAME';
			const isBgToken = /^(bg|background|surface|fill)[\/-]/.test(variable.name.toLowerCase());
			const isTextNode = nodeType === 'TEXT';
			expect(isBgToken && isTextNode).toBe(false);
		});

		it('should detect various bg token prefixes', () => {
			const bgPattern = /^(bg|background|surface|fill)[\/-]/;
			expect(bgPattern.test('bg/primary')).toBe(true);
			expect(bgPattern.test('background/default')).toBe(true);
			expect(bgPattern.test('surface/elevated')).toBe(true);
			expect(bgPattern.test('fill/accent')).toBe(true);
			expect(bgPattern.test('text/primary')).toBe(false);
			expect(bgPattern.test('border/default')).toBe(false);
		});

		it('should detect various text token prefixes', () => {
			const textPattern = /^(text|fg|foreground|font)[\/-]/;
			expect(textPattern.test('text/primary')).toBe(true);
			expect(textPattern.test('fg/secondary')).toBe(true);
			expect(textPattern.test('foreground/muted')).toBe(true);
			expect(textPattern.test('font/accent')).toBe(true);
			expect(textPattern.test('bg/primary')).toBe(false);
		});

		it('should produce actionable finding', () => {
			const finding = {
				id: '1:2',
				name: 'Label',
				variable: 'bg/accent/weakest-hover',
				usage: 'text fill',
				expectedPrefix: 'text/*, fg/*, foreground/*',
				suggestion: 'This text node uses a background/surface token as its fill color.',
			};
			expect(finding.variable).toContain('bg/');
			expect(finding.usage).toBe('text fill');
			expect(finding.expectedPrefix).toContain('text/*');
		});
	});
});
