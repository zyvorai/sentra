// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// The build selects packaged modules. User input is data only.
const modules = import.meta.glob<(ctx: { input:string }) => unknown>('../catalog/*.mjs', {
  eager:true, import:'default',
})

export function previewCatalog(id:string, input:string) {
  const file = '../catalog/' + id + '.mjs'
  if (!Object.hasOwn(modules,file)) throw Error('Unknown starter')
  if (!input.trim() || new TextEncoder().encode(input).length > 32768) throw Error('Provide nonempty input up to 32 KiB.')
  try {
    const result = JSON.stringify(modules[file]({input}), null, 2)
    if (!result || result.length > 131072) throw Error()
    return result
  } catch {
    throw Error('Check input against the sample or reduce the number of rows.')
  }
}
