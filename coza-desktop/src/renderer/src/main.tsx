import { createRoot } from 'react-dom/client'
import { App as AntApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import './styles/global.less'

const container = document.getElementById('root')
if (!container) throw new Error('#root not found')

createRoot(container).render(
  <ConfigProvider
    locale={zhCN}
    theme={{
      token: {
        colorPrimary: '#c8613f',
        colorInfo: '#c8613f',
        colorSuccess: '#3f7d4f',
        colorError: '#b4442f',
        colorText: '#1d1b18',
        colorBorder: '#e8e3dc',
        borderRadius: 8,
        fontFamily:
          "-apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif"
      },
      components: {
        Segmented: { itemSelectedBg: '#f8ece6', itemSelectedColor: '#c8613f' }
      }
    }}
  >
    <AntApp style={{ height: '100%' }}>
      <App />
    </AntApp>
  </ConfigProvider>
)
