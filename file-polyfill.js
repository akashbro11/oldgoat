if (typeof globalThis.File === "undefined") {
	globalThis.File = require("node:buffer").File;
}
