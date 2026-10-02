// Preloaded into the Windows packaging run (build.ps1, NODE_OPTIONS). electron-builder rewrites
// "T3 Code (Beta).exe" several times within seconds and does not retry when another program
// still holds the file, first seen with Electron 44.13.3: EBUSY while it is open elsewhere, then
// UNKNOWN from open() while it is still memory-mapped. Defender logged no detection for it; if one
// ever appears (Get-MpThreatDetection), the file is blocked, not busy.
const fsp = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");

const writeFile = fsp.writeFile;
fsp.writeFile = async function writeFileRetryingBusy(file, ...rest) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeFile.call(this, file, ...rest);
    } catch (error) {
      const busy = error?.code === "EBUSY" || (error?.code === "UNKNOWN" && error.syscall === "open");
      if (!busy || attempt >= 120) throw error;
      console.log(`[ebusy-retry] ${error.code} attempt ${attempt}: ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
};
syncBuiltinESMExports();
