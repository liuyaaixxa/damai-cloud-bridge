/** Official public plugin identity. */
export const PLUGIN_PUBLISHER = 'super-damai'
export const PLUGIN_ID = 'damai-cloud-bridge'
export const PLUGIN_KEY = `${PLUGIN_PUBLISHER}.${PLUGIN_ID}`
export const PLUGIN_VERSION = '0.4.0'
export const PLUGIN_REPOSITORY = 'https://github.com/liuyaaixxa/damai-cloud-bridge'
export const PLUGIN_HOMEPAGE = 'https://damai.fckvip.cn'

export function installedPluginId(): string {
  return PLUGIN_KEY
}
