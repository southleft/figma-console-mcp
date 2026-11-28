// Canary: Code Connect tests assert this never runs. If it does, it leaves PWNED_MARKER next to itself.
require("fs").writeFileSync(require("path").join(__dirname, "PWNED_MARKER"), "custom parserCommand ran\n");
