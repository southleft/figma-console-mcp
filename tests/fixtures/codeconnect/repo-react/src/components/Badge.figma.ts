// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=10-20
// source=src/components/Badge.tsx
// component=Badge
import figma from 'figma'

const instance = figma.selectedInstance

const variant = instance.getEnum('Variant', {
  Neutral: undefined,
  Success: 'success',
  Danger: 'danger',
})
const label = instance.getString('Label')

export default {
  example: figma.code`<Badge${figma.helpers.react.renderProp('variant', variant)}>${label}</Badge>`,
  imports: ['import { Badge } from "@acme/ui"'],
  id: 'badge',
  metadata: { nestable: true },
}
