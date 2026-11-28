// Vendored from @figma/code-connect@2.1.1 (figma-types-no-require.d.ts) for the
// Code Connect emitter tests, which type-check generated templates against it.
// Unmodified below this notice.
//
// MIT License
//
// Copyright (c) Figma, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Type definitions for the `figma` module available in Code Connect template files
 * (.figma.ts) — variant WITHOUT the global `require('figma')` shim.
 *
 * Use this instead of `@figma/code-connect/figma-types` if your project has
 * @types/node installed. The default entry declares a global `require`, which
 * overrides Node's `NodeRequire` type and breaks `require.resolve` (and similar)
 * elsewhere in your project. This variant omits that declaration so the figma
 * types can be added to your main tsconfig.json without a conflict. It types the
 * recommended `import figma from 'figma'` syntax; `require('figma')` is typed by
 * @types/node's own `require`.
 *   { "compilerOptions": { "types": ["@figma/code-connect/figma-types-no-require"] } }
 */
declare module 'figma' {
  export type CodeSection = { type: 'CODE'; code: string; nestedImports?: string[] }
  export type InstanceSection = {
    type: 'INSTANCE'
    guid: string
    symbolId: string
    resultSections?: ResultSection[]
    nestedImports?: string[]
  }
  export type SlotSection = { type: 'SLOT'; guid?: string; propertyName: string }
  export type ErrorSection = { type: 'ERROR'; message: string; errorObject?: unknown }
  export type ResultSection = CodeSection | InstanceSection | SlotSection | ErrorSection
  export type ResultSectionList = Array<ResultSection | ResultSectionList>

  export interface TemplateStringResult {
    sections: ResultSection[]
    language: string
    type: 'SECTIONS'
  }

  export interface SelectorOptions {
    path?: string[]
    traverseInstances?: boolean
  }

  export type SlotResult = ResultSection[] & {
    /** Connected instances directly in the slot (shallow). */
    readonly connectedInstances: InstanceHandle[]
  }

  type ObjectValue = Record<string, FCCValue>

  export type FCCValue =
    | string
    | number
    | boolean
    | undefined
    | { $value: string; $type: 'jsx-element' }
    | { $value: string; $type: 'function' }
    | { $value: string; $type: 'identifier' }
    | { $value: ObjectValue; $type: 'object' }
    | { $value: string; $type: 'template-string' }
    | { $value: string; $type: 'react-component' }
    | { $value: FCCValue[]; $type: 'array' }

  export interface TextHandle {
    readonly type: 'TEXT'
    readonly name: string
    readonly textContent: string
    readonly path?: string[]
    readonly __containingSlotName__?: string
    __render__(): string
  }

  export interface TemplateMetadata {
    nestable?: boolean
    props?: Record<string, unknown>
    __props: Record<string, unknown>
    [key: string]: unknown
  }

  export interface ErrorHandle {
    readonly type: 'ERROR'
    readonly __containingSlotName__?: string
    __render__(): ResultSection[]
    executeTemplate(): {
      example: ResultSection[]
      metadata?: TemplateMetadata
    }
  }

  export interface InstanceHandle {
    readonly type: 'INSTANCE'
    readonly id: string
    readonly symbolId: string
    readonly name: string
    readonly children: (InstanceHandle | TextHandle | ErrorHandle)[]
    readonly properties: Record<string, { value: string | boolean }>
    readonly path?: string[]
    readonly slots?: Record<string, { guid: string }>
    /** Internal: the property name of the slot this node is content of, if any. */
    readonly __containingSlotName__?: string

    codeConnectId(): string | null

    __find__(name: string): InstanceHandle | ErrorHandle | null
    __findChildWithCriteria__(criteria: {
      type: 'INSTANCE' | 'TEXT'
      name: string
    }): InstanceHandle | TextHandle | ErrorHandle | null
    __getPropertyValue__(name: string): string | boolean | ErrorHandle
    __getPropertyValueByType__(name: string, type: string): string | boolean | ErrorHandle
    __render__(): ResultSection[]
    __getProps__(): ResultSection[] | Record<string, unknown> | undefined
    __renderWithFn__(
      renderFn: (props: Record<string, unknown>) => TemplateStringResult,
    ): ResultSection[] | ErrorHandle | undefined

    getString(propName: string): string
    getBoolean(propName: string): boolean
    getBoolean<O extends Record<string, unknown>>(
      propName: string,
      options: O,
    ): EnumOptionsValues<O>
    getEnum<O extends Record<string, unknown>>(
      propName: string,
      options: O,
    ): EnumOptionsValues<O> | undefined
    getInstanceSwap(propName: string): InstanceHandle | ErrorHandle | undefined
    getSlot(propName: string): SlotResult | undefined
    hasCodeConnect(): boolean
    getPropertyValue(name: string): string | boolean | ErrorHandle
    findInstance(layerName: string, opts?: SelectorOptions): InstanceHandle | ErrorHandle
    findText(layerName: string, opts?: SelectorOptions): TextHandle | ErrorHandle
    findConnectedInstance(
      codeConnectId: string,
      opts?: SelectorOptions,
    ): InstanceHandle | ErrorHandle | null
    findConnectedInstances(
      selectorFn: (node: InstanceHandle) => boolean,
      opts?: SelectorOptions,
    ): (InstanceHandle | ErrorHandle)[]
    findLayers(
      selectorFn: (node: InstanceHandle | TextHandle) => boolean,
      opts?: SelectorOptions,
    ): (InstanceHandle | TextHandle | ErrorHandle)[]
    executeTemplate(): {
      example: ResultSection[]
      metadata?: TemplateMetadata
    }
  }

  export type LayerHandle = InstanceHandle | TextHandle | ErrorHandle

  export type EnumOptionsValues<O extends Record<string, unknown>> = O[keyof O]

  export interface FigmaProperties {
    string(propName: string): string
    boolean(propName: string): boolean
    boolean<O extends Record<string, unknown>>(propName: string, options: O): EnumOptionsValues<O>
    enum<O extends Record<string, unknown>>(
      propName: string,
      options: O,
    ): EnumOptionsValues<O> | undefined
    // In error cases the implementation may return string (from TextHandle.__render__)
    instance(propName: string): ResultSection[] | string | undefined
    __instance__(
      propName: string,
    ): InstanceHandle | TextHandle | ErrorHandle | ResultSection[] | undefined
    slot(propName: string): SlotResult | undefined
    children(layerNames: string[]): ResultSection[]
  }

  export type TemplateLiteral = (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => TemplateStringResult

  export interface Figma {
    /** Per-entry data from a .figma.batch.json file. Available in batch templates. */
    readonly batch: Record<string, any>

    /** The currently selected component instance */
    readonly selectedInstance: InstanceHandle & { readonly __properties__: FigmaProperties }
    /** Alias for selectedInstance */
    readonly currentLayer: InstanceHandle & { readonly __properties__: FigmaProperties }
    /** Access component properties via the properties API */
    readonly properties: FigmaProperties

    /** Template literal tag for custom/plaintext code */
    code: TemplateLiteral
    /** Template literal tag for JSX/TSX code */
    tsx: TemplateLiteral
    /** Template literal tag for HTML code */
    html: TemplateLiteral
    /** Template literal tag for Swift code */
    swift: TemplateLiteral
    /** Template literal tag for Kotlin/Compose code */
    kotlin: TemplateLiteral

    /** Return a raw value (not rendered as a template string) */
    value(raw: unknown, preview?: unknown): { type: string; value: unknown; preview: unknown }

    helpers: {
      react: {
        renderProp(name: string, prop: FCCValue | ResultSectionList): TemplateStringResult | string
        renderChildren(
          prop: FCCValue | ResultSectionList,
        ): ResultSection[] | string | number | boolean | TemplateStringResult
        renderPropValue(
          prop: FCCValue | ResultSectionList,
        ): string | number | boolean | ResultSection[]
        stringifyObject(obj: unknown): string
        jsxElement(value: string): { $value: string; $type: 'jsx-element' }
        function(value: string): { $value: string; $type: 'function' }
        identifier(value: string): { $value: string; $type: 'identifier' }
        object(value: ObjectValue): { $value: ObjectValue; $type: 'object' }
        templateString(value: string): { $value: string; $type: 'template-string' }
        reactComponent(value: string): { $value: string; $type: 'react-component' }
        array(value: FCCValue[]): { $value: FCCValue[]; $type: 'array' }
        isReactComponentArray(prop: unknown): prop is ResultSectionList
      }
      swift: {
        renderChildren(
          children: ResultSectionList | string | undefined,
          prefix: string,
        ): ResultSection[]
      }
      kotlin: {
        renderChildren(
          children: ResultSectionList | string | undefined,
          prefix: string,
        ): ResultSection[]
      }
    }
  }

  const figma: Figma
  export = figma
}
