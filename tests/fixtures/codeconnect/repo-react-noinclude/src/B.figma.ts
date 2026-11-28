// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=20-1
// component=B
import figma from 'figma'

const instance = figma.selectedInstance
const label = instance.getString('Label')

export default {
  example: figma.code`<B>${label}</B>`,
  imports: ['import { B } from "./B"'],
  id: 'b',
}
