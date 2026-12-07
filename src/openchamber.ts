/** Entry for the plugin bundled with the OpenChamber extension. Standalone installations use index.ts. */
import { createPlugin } from "./index.ts"
import { setupOpenChamberJev } from "./jev/panel-runtime.ts"

export default createPlugin(undefined, setupOpenChamberJev)
