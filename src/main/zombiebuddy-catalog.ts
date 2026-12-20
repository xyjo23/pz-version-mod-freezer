// Windows x64 only. Match both files to the same row before installation.
// https://github.com/zed-0xff/ZombieBuddy/releases/tag/v2.3.4 (JAR)
// https://github.com/zed-0xff/ZombieBuddy/releases/tag/v2.3.3 (JAR + DLL)
// Workshop item 3619862853 supplies that same DLL alongside the 2.3.4 JAR.
const windowsLoader = {
  dll: 'C2AE9335E717EE24B2F4A40D1A3BF77F1519762A72A0459E766A2BBAFC077F6C',
  dllBytes: 5120
}

export const zombieCatalog = Object.freeze([
  Object.freeze({
    version: '2.3.4',
    jar: 'EB79B9876332010733A8E0D7CE4FE0377846059A9E28859029E2A0FB449F6CF2',
    jarBytes: 13_254_999,
    ...windowsLoader
  }),
  Object.freeze({
    version: '2.3.3',
    jar: 'C000C1AB79873314DB73F53B971AE004272AA145C03A0A42F1A61279C54837FE',
    jarBytes: 13_254_997,
    ...windowsLoader
  })
])
