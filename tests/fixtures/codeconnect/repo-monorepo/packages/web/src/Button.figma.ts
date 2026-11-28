// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=40-1
// component=Button
import figma from 'figma'

const instance = figma.selectedInstance
const label = instance.getString('Label')

export default {
  example: figma.code`<Button>${label}</Button>`,
  imports: ['import { Button } from "@acme/web"'],
  id: 'button',
}
