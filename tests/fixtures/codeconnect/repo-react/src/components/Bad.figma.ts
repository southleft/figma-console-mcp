// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=10-40
// component=Card
import figma from 'figma'
import { capitalize } from 'lodash'

const instance = figma.selectedInstance
const title = instance.getString('Title')

export default {
  example: figma.code`<Card title="${capitalize(title)}" />`,
  id: 'card',
}
