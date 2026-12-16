import Page0 from './accounts.js'
import Page1 from './stickers.js'
import Page2 from './bots.js'
import './style.css'
import type { ClientModule } from 'cordis-webui-react/client'
export default {
  pages: [
    {
      path: '/platform-accounts',
      title: 'Platform accounts',
      icon: 'account',
      group: 'Accounts',
      component: Page0,
    },
    {
      path: '/sticker-packs',
      title: 'Sticker collections',
      icon: 'smile',
      group: 'Accounts',
      component: Page1,
    },
    {
      path: '/bots',
      title: 'Your bots',
      icon: 'bot',
      group: 'Accounts',
      component: Page2,
    },
  ],
} satisfies ClientModule
