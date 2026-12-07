window.__ModuleLoader__.load({
  id: 'dsh-wechat-drafts',
  factory(require) {
    const { createElement } = require('react')

    function SettingsPage() {
      const url = new URL('api/wechat-drafts/panel', document.baseURI).href
      return createElement('iframe', {
        title: '微信草稿设置', src: url,
        style: { width: '100%', height: 'min(72vh, 780px)', minHeight: '320px', border: 0, borderRadius: '12px', display: 'block' },
      })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'wechat-drafts', order: 40, label: '微信草稿',
        }, SettingsPage))
      },
    }
  },
})
