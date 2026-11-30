import { mergeConfig, type UserConfig } from "vite";

import common from "./vite.common";

const config: UserConfig = {
    define: {
        DEBUG_CLIENT: true
    }
};

export default mergeConfig(common, config);
