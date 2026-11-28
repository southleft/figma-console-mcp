package com.acme.ui

import com.figma.code.connect.FigmaConnect
import com.figma.code.connect.FigmaProperty
import com.figma.code.connect.FigmaType

@FigmaConnect(url = "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=70-1")
class ButtonDoc {
    @FigmaProperty(FigmaType.Text, "Label")
    val label: String = "Label"

    @Composable
    fun ComponentExample() {
        AcmeButton(label = label)
    }
}
