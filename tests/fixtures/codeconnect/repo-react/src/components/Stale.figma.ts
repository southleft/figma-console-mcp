// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=10-30
// source=src/components/Button.tsx
// component=Button
import figma from 'figma'

const instance = figma.selectedInstance

// "size" (lower case) doesn't match the Figma property "Size".
const size = instance.getEnum('size', {
  Small: 'sm',
  Medium: undefined,
  Large: 'lg',
})
const variant = instance.getEnum('Variant', {
  Primary: 'primary',
  Huge: 'huge', // Figma's Huge isn't a Variant option anymore
})
const icon = instance.findInstance('Leading Icon')
let iconCode
if (icon && icon.type === 'INSTANCE') {
  iconCode = icon.executeTemplate().example
}

export default {
  example: figma.code`<Button${figma.helpers.react.renderProp('size', size)}${figma.helpers.react.renderProp('variant', variant)}>${iconCode}</Button>`,
  imports: ['import { Button } from "@acme/ui"'],
  id: 'button',
  metadata: { nestable: true },
}
