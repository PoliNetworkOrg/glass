import {
  Glass,
  GlassLayer,
  GlassProvider,
  type GlassProps,
  glassPresets,
  type SceneConfig,
  SceneConfigSchema,
} from "@polinetwork/glass"

const options: SceneConfig = SceneConfigSchema.parse(glassPresets.regular)
const props: GlassProps = { color: "#fff", options, children: "Glass" }

export const valid = (
  <GlassProvider>
    <GlassLayer layer={1}>
      <Glass {...props} />
    </GlassLayer>
  </GlassProvider>
)

// @ts-expect-error blur must be numeric.
export const invalid = <Glass color="#fff" options={{ plane: { blur: "nope" } }}>Glass</Glass>
