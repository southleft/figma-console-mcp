import figma from 'figma'

const instance = figma.selectedInstance
const label = instance.getString('Label')

export default {
  example: figma.code`<Input label="${label}" />`,
  id: 'input',
}
