import { buffer } from 'node:stream/consumers'
import { ZipFile } from 'yazl'

// Synthetic class metadata and initializer for the version parser. No game,
// JVM, Steam installation, Workshop content or external input is needed.
export const fixtureIdentity = async () => {
  const u2 = (value) => Buffer.from([value >> 8, value & 255])
  const utf = (value) => Buffer.concat([Buffer.from([1]), u2(value.length), Buffer.from(value)])
  const ref = (tag, ...ids) => Buffer.concat([Buffer.from([tag]), ...ids.map(u2)])
  const code = Buffer.from([0xbb, 0, 6, 0x59, 0x10, 42, 0x10, 21, 0xb7, 0, 10, 0x57, 0xb1])
  const bytes = Buffer.concat([
    Buffer.from('cafebabe', 'hex'), u2(0), u2(61), u2(14),
    utf('zombie/core/Core'), ref(7, 1), utf('java/lang/Object'), ref(7, 3),
    utf('zombie/core/GameVersion'), ref(7, 5), utf('<init>'), utf('(II)V'), ref(12, 7, 8), ref(10, 6, 9),
    utf('<clinit>'), utf('()V'), utf('Code'),
    u2(33), u2(2), u2(4), u2(0), u2(0), u2(1),
    u2(8), u2(11), u2(12), u2(1), u2(13), u2(0), u2(12 + code.length),
    u2(4), u2(0), u2(0), u2(code.length), code, u2(0), u2(0), u2(0)
  ])
  const zip = new ZipFile()
  zip.addBuffer(bytes, 'zombie/core/Core.class')
  zip.end()
  return buffer(zip.outputStream)
}
