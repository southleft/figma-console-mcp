// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=40-1
// component=ButtonView
import figma from 'figma'

const instance = figma.selectedInstance
const label = instance.getString('Label')

export default {
  example: figma.swift`ButtonView("${label}")`,
  id: 'button-view',
}
