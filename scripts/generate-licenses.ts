/**
 * Deterministic single-source generator & static drift gate for Vela's
 * Open-Source Licenses & Acknowledgements manifests (Desktop + iOS).
 *
 * Inspects real direct dependencies across:
 *   - packages/vela/package.json                             (Core & AI)
 *   - apps/desktop/package.json                              (Desktop & UI)
 *   - apps/desktop/native/screen-host/go.mod                 (Native & Media)
 *   - apps/desktop/src/assets/fonts/*-LICENSE.txt            (Fonts)
 *   - apps/mobile/Packages/VelaMobile/Package.swift          (iOS)
 *     + apps/mobile/Packages/VelaMobile/Package.resolved
 *
 * Zero network requests; 100% deterministic across macOS & Linux CI.
 *
 * Usage:
 *   bun scripts/generate-licenses.ts          # write generated manifests
 *   bun scripts/generate-licenses.ts --check  # fail non-zero on drift
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..')

export const DESKTOP_OUTPUT_REL =
  'apps/desktop/src/shared/open-source-licenses.generated.ts'
export const IOS_OUTPUT_REL =
  'apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources/open-source-licenses.json'

export type DesktopLicenseCategory = 'desktop' | 'core' | 'native' | 'fonts'
export type LicenseCategory = DesktopLicenseCategory | 'ios'
export type SpecialThanksId = 'pi' | 'herdrCore' | 'alma'

export interface GeneratedLicenseEntry {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly license: string
  readonly category: LicenseCategory
  readonly url?: string
  readonly description?: string
  readonly licenseText: string
}

export interface GeneratedSpecialThanks {
  readonly id: SpecialThanksId
  readonly name: string
  readonly url?: string
  readonly license?: string
  readonly note: string
}

export interface GeneratedLicenseManifest {
  readonly desktop: readonly GeneratedLicenseEntry[]
  readonly ios: readonly GeneratedLicenseEntry[]
  readonly specialThanks: readonly GeneratedSpecialThanks[]
}

const LICENSE_FILE_PRIORITY = [
  'license',
  'license.md',
  'license.txt',
  'licence',
  'licence.md',
  'licence.txt',
  'copying',
  'copying.md',
  'copying.txt',
] as const

const NOTICE_FILE_NAMES = new Set(['notice', 'notice.md', 'notice.txt'])

const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

const APACHE_2_0_TEXT = `                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.`

const PION_MIT_TEXT = `MIT License

Copyright (c) 2023 The Pion community <https://pion.ly>

${MIT_BODY}`

const SWIFTTERM_MIT_TEXT = `Copyright (c) 2019-2026 Miguel de Icaza (https://github.com/migueldeicaza)
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

${MIT_BODY}`

const TEXTUAL_MIT_TEXT = `MIT License

Copyright (c) 2024 Guille Gonzalez

${MIT_BODY}`

const WEBRTC_BSD_TEXT = `BSD 3-Clause License
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Google WebRTC
Copyright (c) 2011, The WebRTC project authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

  * Redistributions of source code must retain the above copyright
    notice, this list of conditions and the following disclaimer.

  * Redistributions in binary form must reproduce the above copyright
    notice, this list of conditions and the following disclaimer in
    the documentation and/or other materials provided with the
    distribution.

  * Neither the name of Google nor the names of its contributors may
    be used to endorse or promote products derived from this software
    without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE
USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`

interface CuratedMetadata {
  readonly displayName?: string
  readonly license: string
  readonly url: string
  readonly description: string
  readonly licenseText: string
}

const GO_MODULE_METADATA: Readonly<Record<string, CuratedMetadata>> = {
  'github.com/ebitengine/purego': {
    license: 'Apache-2.0',
    url: 'https://github.com/ebitengine/purego',
    description: 'Call C and Objective-C libraries from Go without cgo.',
    licenseText: APACHE_2_0_TEXT,
  },
  'github.com/pion/interceptor': {
    license: 'MIT',
    url: 'https://github.com/pion/interceptor',
    description: 'Pluggable RTP/RTCP interceptor pipeline for Pion WebRTC.',
    licenseText: PION_MIT_TEXT,
  },
  'github.com/pion/rtcp': {
    license: 'MIT',
    url: 'https://github.com/pion/rtcp',
    description: 'Go implementation of RTCP feedback and control packets.',
    licenseText: PION_MIT_TEXT,
  },
  'github.com/pion/rtp': {
    license: 'MIT',
    url: 'https://github.com/pion/rtp',
    description: 'Go implementation of RTP packetization for WebRTC media.',
    licenseText: PION_MIT_TEXT,
  },
  'github.com/pion/webrtc/v4': {
    license: 'MIT',
    url: 'https://github.com/pion/webrtc',
    description: 'Pure Go implementation of the WebRTC API.',
    licenseText: PION_MIT_TEXT,
  },
}

const SPM_PACKAGE_METADATA: Readonly<Record<string, CuratedMetadata>> = {
  swiftterm: {
    displayName: 'SwiftTerm',
    license: 'MIT',
    url: 'https://github.com/migueldeicaza/SwiftTerm',
    description: 'Native Swift VT100/Xterm terminal emulator for iOS.',
    licenseText: SWIFTTERM_MIT_TEXT,
  },
  textual: {
    displayName: 'Textual',
    license: 'MIT',
    url: 'https://github.com/glows777/textual',
    description:
      'Native SwiftUI Markdown and rich text rendering (Vela fork of gonzalezreal/textual).',
    licenseText: TEXTUAL_MIT_TEXT,
  },
  webrtc: {
    displayName: 'WebRTC',
    license: 'BSD-3-Clause',
    url: 'https://github.com/stasel/WebRTC',
    description:
      'Prebuilt WebRTC.xcframework for hardware-decoded iOS Remote Screen Control.',
    licenseText: WEBRTC_BSD_TEXT,
  },
}

interface FontLicenseMetadata {
  readonly name: string
  readonly version: string
  readonly license: string
  readonly url: string
  readonly description: string
}

const FONT_METADATA: Readonly<Record<string, FontLicenseMetadata>> = {
  'Barlow-LICENSE.txt': {
    name: 'Barlow',
    version: '1.422',
    license: 'OFL-1.1',
    url: 'https://github.com/jpt/barlow',
    description: 'Low-contrast grotesk display typeface family.',
  },
  'Geist-LICENSE.txt': {
    name: 'Geist & Geist Mono',
    version: '5.3.1',
    license: 'OFL-1.1',
    url: 'https://github.com/vercel/geist-font',
    description: 'Primary UI sans-serif and monospace variable typefaces.',
  },
  'JapaneseFonts-LICENSE.txt': {
    name: 'Dela Gothic One & Shippori Mincho B1',
    version: 'Subset',
    license: 'OFL-1.1',
    url: 'https://github.com/syakuzen/DelaGothic',
    description: 'Subsetted Japanese display typefaces for Vela brand prints.',
  },
}

export const SPECIAL_THANKS: readonly GeneratedSpecialThanks[] = [
  {
    id: 'pi',
    name: 'pi',
    url: 'https://github.com/earendil-works/pi',
    license: 'MIT',
    note: 'CLI, agent loop, and TUI design alignment (@earendil-works/pi-tui).',
  },
  {
    id: 'herdrCore',
    name: 'herdr-core',
    note: 'Persistent local and remote SSH terminal session host powering Vela Projects and Agents.',
  },
  {
    id: 'alma',
    name: 'yetone/alma',
    url: 'https://github.com/yetone/alma',
    license: 'MIT',
    note: 'MIT open-source architecture and remote-screen inspiration.',
  },
]

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareAsciiCaseInsensitive(a: string, b: string): number {
  return compareAscii(a.toLowerCase(), b.toLowerCase()) || compareAscii(a, b)
}

function normalizeNewlines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
}

function normalizeDescription(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

/** Normalizes npm/Go/SPM repository or homepage URLs into a clean canonical HTTPS URL. */
export function normalizeCanonicalHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let value = raw.trim()
  if (!value) return undefined
  if (value.startsWith('git+')) value = value.slice(4)
  if (value.startsWith('git://')) value = `https://${value.slice(6)}`
  if (value.startsWith('github:')) {
    value = `https://github.com/${value.slice(7)}`
  } else if (value.startsWith('gitlab:')) {
    value = `https://gitlab.com/${value.slice(7)}`
  } else if (value.startsWith('bitbucket:')) {
    value = `https://bitbucket.org/${value.slice(10)}`
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    value = `https://github.com/${value}`
  }
  if (value.startsWith('http://')) {
    value = `https://${value.slice(7)}`
  }
  if (!value.startsWith('https://')) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:') return undefined
    parsed.hash = ''
    let pathname = parsed.pathname.replace(/\.git$/i, '')
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1)
    }
    parsed.pathname = pathname
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return undefined
  }
}

function extractNpmAuthor(author: unknown): string | undefined {
  if (typeof author === 'string') {
    const cleaned = author
      .replace(/\s*<[^>]+>\s*/g, ' ')
      .replace(/\s*\([^)]+\)\s*/g, ' ')
      .trim()
    return cleaned || undefined
  }
  if (author && typeof author === 'object' && 'name' in author) {
    const name = (author as { name?: unknown }).name
    if (typeof name === 'string' && name.trim()) return name.trim()
  }
  return undefined
}

function buildSpdxFallbackText(
  spdx: string,
  name: string,
  author?: string,
): string {
  const holder = author ?? `${name} authors`
  if (spdx === 'MIT') {
    return `MIT License\n\nCopyright (c) ${holder}\n\n${MIT_BODY}`
  }
  if (spdx === 'Apache-2.0') {
    return normalizeNewlines(APACHE_2_0_TEXT)
  }
  throw new Error(
    `generate-licenses: npm package "${name}" has no bundled LICENSE file and unsupported SPDX fallback "${spdx}"`,
  )
}

function resolveNpmPackageDir(
  repoRoot: string,
  pkgName: string,
  workspaceRel: string,
): string {
  const candidates = [
    join(repoRoot, workspaceRel, 'node_modules', pkgName),
    join(repoRoot, 'node_modules', pkgName),
    join(repoRoot, 'apps/desktop/node_modules', pkgName),
    join(repoRoot, 'packages/vela/node_modules', pkgName),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  throw new Error(
    `generate-licenses: unable to find installed npm package "${pkgName}" in node_modules (run bun install first)`,
  )
}

function readNpmLicenseText(
  pkgDir: string,
  spdx: string,
  pkgName: string,
  author?: string,
): string {
  const files = readdirSync(pkgDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareAscii)

  const lowerToActual = new Map<string, string>()
  for (const file of files) {
    const lower = file.toLowerCase()
    if (!lowerToActual.has(lower)) lowerToActual.set(lower, file)
  }

  let licenseFile: string | undefined
  for (const candidate of LICENSE_FILE_PRIORITY) {
    const hit = lowerToActual.get(candidate)
    if (hit) {
      licenseFile = hit
      break
    }
  }
  if (!licenseFile) {
    licenseFile = files.find((file) => /^(licen[cs]e|copying)/i.test(file))
  }

  const primaryText = licenseFile
    ? normalizeNewlines(readFileSync(join(pkgDir, licenseFile), 'utf8'))
    : buildSpdxFallbackText(spdx, pkgName, author)

  const noticeFile = files.find((file) =>
    NOTICE_FILE_NAMES.has(file.toLowerCase()),
  )
  if (!noticeFile) return primaryText

  const noticeText = normalizeNewlines(
    readFileSync(join(pkgDir, noticeFile), 'utf8'),
  )
  return noticeText ? `${primaryText}\n\n---\n\n${noticeText}` : primaryText
}

function collectNpmDependencies(
  repoRoot: string,
  workspaceRel: string,
  category: 'core' | 'desktop',
  skipNames: ReadonlySet<string>,
): GeneratedLicenseEntry[] {
  const manifestPath = join(repoRoot, workspaceRel, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const deps = manifest.dependencies ?? {}
  const entries: GeneratedLicenseEntry[] = []

  for (const name of Object.keys(deps).sort(compareAscii)) {
    if (skipNames.has(name)) continue
    const pkgDir = resolveNpmPackageDir(repoRoot, name, workspaceRel)
    const pkgJson = JSON.parse(
      readFileSync(join(pkgDir, 'package.json'), 'utf8'),
    ) as {
      version?: string
      license?: string | { type?: string }
      repository?: string | { url?: string }
      homepage?: string
      description?: string
      author?: unknown
    }
    const version = pkgJson.version?.trim()
    if (!version) {
      throw new Error(
        `generate-licenses: missing version in ${join(pkgDir, 'package.json')}`,
      )
    }
    const spdx =
      typeof pkgJson.license === 'string'
        ? pkgJson.license.trim()
        : pkgJson.license?.type?.trim()
    if (!spdx) {
      throw new Error(
        `generate-licenses: missing license field in ${join(pkgDir, 'package.json')}`,
      )
    }
    const repoRaw =
      typeof pkgJson.repository === 'string'
        ? pkgJson.repository
        : pkgJson.repository?.url
    const url =
      normalizeCanonicalHttpsUrl(repoRaw) ??
      normalizeCanonicalHttpsUrl(pkgJson.homepage)
    const author = extractNpmAuthor(pkgJson.author)
    const licenseText = readNpmLicenseText(pkgDir, spdx, name, author)

    entries.push({
      id: `${category}:${name}`,
      name,
      version,
      license: spdx,
      category,
      ...(url ? { url } : {}),
      ...(normalizeDescription(pkgJson.description)
        ? { description: normalizeDescription(pkgJson.description) }
        : {}),
      licenseText,
    })
  }

  return entries
}

/** Parses direct `require` entries (excluding `// indirect`) from a `go.mod` file. */
export function parseDirectGoRequires(
  goModText: string,
): Array<{ module: string; version: string }> {
  const results: Array<{ module: string; version: string }> = []
  let inBlock = false
  for (const rawLine of goModText.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('//')) continue
    if (trimmed === 'require (' || trimmed.startsWith('require (')) {
      inBlock = true
      continue
    }
    if (inBlock && trimmed === ')') {
      inBlock = false
      continue
    }
    const isIndirect = /\/\/\s*indirect\b/.test(trimmed)
    if (isIndirect) continue
    const withoutComment = trimmed.replace(/\/\/.*$/, '').trim()
    if (!withoutComment) continue

    const line = inBlock
      ? withoutComment
      : withoutComment.startsWith('require ')
        ? withoutComment.slice('require '.length).trim()
        : ''
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length >= 2) {
      results.push({ module: parts[0]!, version: parts[1]! })
    }
  }
  return results.sort((a, b) => compareAscii(a.module, b.module))
}

function collectGoDependencies(repoRoot: string): GeneratedLicenseEntry[] {
  const goModPath = join(repoRoot, 'apps/desktop/native/screen-host/go.mod')
  const direct = parseDirectGoRequires(readFileSync(goModPath, 'utf8'))
  return direct.map(({ module: mod, version }) => {
    const curated = GO_MODULE_METADATA[mod]
    if (!curated) {
      throw new Error(
        `generate-licenses: missing curated license metadata for direct Go module "${mod}" in scripts/generate-licenses.ts`,
      )
    }
    return {
      id: `native:${mod}`,
      name: mod,
      version: version.replace(/^v/, ''),
      license: curated.license,
      category: 'native' as const,
      url: curated.url,
      description: curated.description,
      licenseText: normalizeNewlines(curated.licenseText),
    }
  })
}

function collectFontLicensesFromDir(
  repoRoot: string,
  fontsDirRel: string,
  idPrefix: string,
): GeneratedLicenseEntry[] {
  const fontsDir = join(repoRoot, fontsDirRel)
  const files = readdirSync(fontsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('-LICENSE.txt'))
    .map((entry) => entry.name)
    .sort(compareAscii)

  return files.map((file) => {
    const text = normalizeNewlines(readFileSync(join(fontsDir, file), 'utf8'))
    const meta = FONT_METADATA[file]
    if (!meta) {
      throw new Error(
        `generate-licenses: missing curated font metadata for "${fontsDirRel}/${file}" in scripts/generate-licenses.ts`,
      )
    }
    return {
      id: `${idPrefix}:${file}`,
      name: meta.name,
      version: meta.version,
      license: meta.license,
      category: 'fonts' as const,
      url: meta.url,
      description: meta.description,
      licenseText: text,
    }
  })
}

/** Parses direct `.package(url: ...)` declarations from `Package.swift`. */
export function parseDirectSpmPackages(
  packageSwiftText: string,
): Array<{ identity: string; url: string; declaredVersion?: string }> {
  const results: Array<{
    identity: string
    url: string
    declaredVersion?: string
  }> = []
  const re = /\.package\s*\(\s*url:\s*"([^"]+)"\s*,\s*([^)]+)\)/g
  for (const match of packageSwiftText.matchAll(re)) {
    const rawUrl = match[1]!
    const spec = match[2]!
    const url = normalizeCanonicalHttpsUrl(rawUrl)
    if (!url) continue
    const lastSeg = url.split('/').pop() ?? rawUrl
    const identity = lastSeg.replace(/\.git$/i, '').toLowerCase()
    const versionMatch = spec.match(/"([^"]+)"/)
    results.push({
      identity,
      url,
      declaredVersion: versionMatch?.[1],
    })
  }
  return results.sort((a, b) => compareAscii(a.identity, b.identity))
}

function collectIosDependencies(repoRoot: string): GeneratedLicenseEntry[] {
  const swiftPkgDir = join(repoRoot, 'apps/mobile/Packages/VelaMobile')
  const packageSwift = readFileSync(join(swiftPkgDir, 'Package.swift'), 'utf8')
  const resolvedPath = join(swiftPkgDir, 'Package.resolved')
  const pinnedVersions = new Map<string, string>()

  if (existsSync(resolvedPath)) {
    const parsed = JSON.parse(readFileSync(resolvedPath, 'utf8')) as {
      pins?: Array<{
        identity?: string
        state?: { version?: string; revision?: string }
      }>
    }
    for (const pin of parsed.pins ?? []) {
      const id = pin.identity?.toLowerCase()
      const ver = pin.state?.version ?? pin.state?.revision?.slice(0, 8)
      if (id && ver) pinnedVersions.set(id, ver)
    }
  }

  const spmEntries = parseDirectSpmPackages(packageSwift).map((pkg) => {
    const curated = SPM_PACKAGE_METADATA[pkg.identity]
    if (!curated) {
      throw new Error(
        `generate-licenses: missing curated license metadata for direct SwiftPM package "${pkg.identity}" (${pkg.url}) in scripts/generate-licenses.ts`,
      )
    }
    const name = curated.displayName ?? pkg.identity
    const version = pinnedVersions.get(pkg.identity) ?? pkg.declaredVersion
    if (!version) {
      throw new Error(
        `generate-licenses: unable to resolve pinned version for SwiftPM package "${pkg.identity}"`,
      )
    }
    return {
      id: `ios:${name}`,
      name,
      version,
      license: curated.license,
      category: 'ios' as const,
      url: curated.url,
      description: curated.description,
      licenseText: normalizeNewlines(curated.licenseText),
    }
  })

  const iosFontEntries = collectFontLicensesFromDir(
    repoRoot,
    'apps/mobile/Vela/Art',
    'ios:fonts',
  )

  return [...spmEntries, ...iosFontEntries]
}

export function buildLicenseManifest(
  repoRoot: string = REPO_ROOT,
): GeneratedLicenseManifest {
  const coreEntries = collectNpmDependencies(
    repoRoot,
    'packages/vela',
    'core',
    new Set(),
  )
  const coreNames = new Set(coreEntries.map((entry) => entry.name))
  const desktopEntries = collectNpmDependencies(
    repoRoot,
    'apps/desktop',
    'desktop',
    new Set(['@glows777/vela', ...coreNames]),
  )
  const nativeEntries = collectGoDependencies(repoRoot)
  const fontEntries = collectFontLicensesFromDir(
    repoRoot,
    'apps/desktop/src/assets/fonts',
    'fonts',
  )
  const iosEntries = collectIosDependencies(repoRoot)

  const desktop = [
    ...desktopEntries,
    ...coreEntries,
    ...nativeEntries,
    ...fontEntries,
  ].sort(
    (a, b) =>
      compareAsciiCaseInsensitive(a.name, b.name) || compareAscii(a.id, b.id),
  )

  const ios = [...iosEntries].sort(
    (a, b) =>
      compareAsciiCaseInsensitive(a.name, b.name) || compareAscii(a.id, b.id),
  )

  return {
    desktop,
    ios,
    specialThanks: SPECIAL_THANKS,
  }
}

function formatBiomeTsString(value: string): string {
  const json = JSON.stringify(value)
  let singleCount = 0
  let doubleCount = 0
  for (const ch of value) {
    if (ch === "'") singleCount += 1
    else if (ch === '"') doubleCount += 1
  }
  if (singleCount > doubleCount) {
    return json
  }
  const inner = json.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")
  return `'${inner}'`
}

/** Renders `apps/desktop/src/shared/open-source-licenses.generated.ts` (Biome-clean & <= 800L). */
export function renderDesktopLicensesModule(
  manifest: GeneratedLicenseManifest,
): string {
  const uniqueTexts: string[] = []
  const textIndexByContent = new Map<string, number>()

  for (const entry of manifest.desktop) {
    if (!textIndexByContent.has(entry.licenseText)) {
      textIndexByContent.set(entry.licenseText, uniqueTexts.length)
      uniqueTexts.push(entry.licenseText)
    }
  }

  const lines: string[] = [
    '// Generated by scripts/generate-licenses.ts — do not edit by hand.',
    '// Regenerate with: bun scripts/generate-licenses.ts',
    '',
    "export type OpenSourceCategory = 'desktop' | 'core' | 'native' | 'fonts'",
    '',
    "export type SpecialThanksId = 'pi' | 'herdrCore' | 'alma'",
    '',
    'export interface OpenSourceLicenseEntry {',
    '  readonly id: string',
    '  readonly name: string',
    '  readonly version: string',
    '  readonly license: string',
    '  readonly category: OpenSourceCategory',
    '  readonly url?: string',
    '  readonly description?: string',
    '  readonly licenseText: string',
    '}',
    '',
    'export interface SpecialThanksEntry {',
    '  readonly id: SpecialThanksId',
    '  readonly name: string',
    '  readonly url?: string',
    '  readonly license?: string',
    '}',
    '',
    'const LICENSE_TEXTS: readonly string[] = [',
    ...uniqueTexts.map((text) => `  ${formatBiomeTsString(text)},`),
    ']',
    '',
    'type CompactRow = readonly [',
    '  id: string,',
    '  name: string,',
    '  version: string,',
    '  license: string,',
    '  category: OpenSourceCategory,',
    '  textIndex: number,',
    '  url: string | null,',
    '  description: string | null,',
    ']',
    '',
    'const COMPACT_ROWS_JSON: readonly string[] = [',
  ]

  for (const entry of manifest.desktop) {
    const idx = textIndexByContent.get(entry.licenseText)!
    const tuple = [
      entry.id,
      entry.name,
      entry.version,
      entry.license,
      entry.category,
      idx,
      entry.url ?? null,
      entry.description ?? null,
    ]
    lines.push(`  ${formatBiomeTsString(JSON.stringify(tuple))},`)
  }

  lines.push(
    ']',
    '',
    'export const OPEN_SOURCE_LICENSES: readonly OpenSourceLicenseEntry[] =',
    '  COMPACT_ROWS_JSON.map((raw) => {',
    '    const [id, name, version, license, category, textIndex, url, description] =',
    '      JSON.parse(raw) as CompactRow',
    '    return {',
    '      id,',
    '      name,',
    '      version,',
    '      license,',
    '      category,',
    '      ...(url ? { url } : {}),',
    '      ...(description ? { description } : {}),',
    '      licenseText: LICENSE_TEXTS[textIndex]!,',
    '    }',
    '  })',
    '',
    'export const SPECIAL_THANKS: readonly SpecialThanksEntry[] = [',
  )

  for (const item of manifest.specialThanks) {
    const props = [
      `    id: ${formatBiomeTsString(item.id)},`,
      `    name: ${formatBiomeTsString(item.name)},`,
    ]
    if (item.url) props.push(`    url: ${formatBiomeTsString(item.url)},`)
    if (item.license) {
      props.push(`    license: ${formatBiomeTsString(item.license)},`)
    }
    lines.push('  {', ...props, '  },')
  }

  lines.push(']', '')
  return lines.join('\n')
}

/** Renders `apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources/open-source-licenses.json`. */
export function renderIosLicensesJson(
  manifest: GeneratedLicenseManifest,
): string {
  return `${JSON.stringify(
    {
      specialThanks: manifest.specialThanks,
      packages: manifest.ios,
    },
    null,
    2,
  )}\n`
}

export interface LicenseSyncResult {
  readonly ok: boolean
  readonly driftedFiles: readonly string[]
  readonly desktopCount: number
  readonly iosCount: number
}

export function runGenerateLicenses(options: {
  repoRoot?: string
  checkOnly: boolean
}): LicenseSyncResult {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const manifest = buildLicenseManifest(repoRoot)
  const expectedDesktop = renderDesktopLicensesModule(manifest)
  const expectedIos = renderIosLicensesJson(manifest)

  const targets = [
    {
      rel: DESKTOP_OUTPUT_REL,
      abs: join(repoRoot, DESKTOP_OUTPUT_REL),
      content: expectedDesktop,
    },
    {
      rel: IOS_OUTPUT_REL,
      abs: join(repoRoot, IOS_OUTPUT_REL),
      content: expectedIos,
    },
  ]

  const driftedFiles: string[] = []
  for (const target of targets) {
    const current = existsSync(target.abs)
      ? readFileSync(target.abs, 'utf8')
      : null
    if (current !== target.content) {
      driftedFiles.push(target.rel)
      if (!options.checkOnly) {
        writeFileSync(target.abs, target.content, 'utf8')
      }
    }
  }

  return {
    ok: options.checkOnly ? driftedFiles.length === 0 : true,
    driftedFiles,
    desktopCount: manifest.desktop.length,
    iosCount: manifest.ios.length,
  }
}

if (import.meta.main) {
  const checkOnly = process.argv.includes('--check')
  const result = runGenerateLicenses({ checkOnly })
  if (checkOnly) {
    if (!result.ok) {
      console.error(
        `open-source licenses manifest drift detected in:\n${result.driftedFiles.map((f) => `  - ${f}`).join('\n')}\nRun: bun scripts/generate-licenses.ts`,
      )
      process.exit(1)
    }
    console.log(
      `open-source licenses: ok (${result.desktopCount} desktop, ${result.iosCount} iOS)`,
    )
  } else {
    console.log(
      `open-source licenses: generated (${result.desktopCount} desktop, ${result.iosCount} iOS; ${result.driftedFiles.length} file(s) updated)`,
    )
  }
}
