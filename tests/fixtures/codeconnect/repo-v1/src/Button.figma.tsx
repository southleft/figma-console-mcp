import figma from '@figma/code-connect'
import { Button, IconButton } from './Button'

figma.connect(Button, 'https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=30-1', {
  props: {
    variant: figma.enum('Variant', { Primary: 'primary', Secondary: 'secondary' }),
    size: figma.enum('Size', { Small: 'sm', Medium: undefined, Large: 'lg' }),
    disabled: figma.boolean('Disabled'),
    label: figma.string('Label'),
    icon: figma.boolean('Show Icon', { true: figma.instance('Icon'), false: undefined }),
    labelText: figma.nestedProps('Label Layer', { text: figma.string('Text') }),
  },
  // Figma's "Variant" axis maps 1:1; the label goes in children
  example: ({ variant, size, disabled, label, icon }) => (
    <Button variant={variant} size={size} disabled={disabled} icon={icon}>
      {label} — don't truncate
    </Button>
  ),
})

// Two variant-restricted mappings on one node: Type=Icon renders IconButton, Type=Text renders Button.
figma.connect(IconButton, 'https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=30-2', {
  variant: { Type: 'Icon' },
  props: {
    icon: figma.instance('Icon'),
  },
  example: ({ icon }) => <IconButton icon={icon} />,
})

figma.connect(Button, 'https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=30-2', {
  variant: { Type: 'Text' },
  props: {
    label: figma.string('Label'),
  },
  example: ({ label }) => <Button>{label}</Button>,
})
