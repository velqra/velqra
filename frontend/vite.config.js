import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  
  server: {
    host: '0.0.0.0',
    port: 10000,
    proxy: {
      '/sitemap.xml': {
        target: 'http://localhost:5000',
        changeOrigin: true,
        rewrite: () => '/api/sitemap.xml'
      },
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      },
      '/uploads': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    },
    allowedHosts: [
      'velqra.co',
      'www.velqra.co',
      'atelimarket-frontend-xzjb.onrender.com',
      '.onrender.com',
      'localhost'
    ]
  },
  
  preview: {
    host: '0.0.0.0',
    port: 10000,
    allowedHosts: [
      'velqra.co',
      'www.velqra.co',
      'atelimarket-frontend-xzjb.onrender.com',
      '.onrender.com',
      'localhost'
    ]
  },
  
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: 'hidden',
    minify: 'oxc',
    rollupOptions: {
      output: {
        manualChunks(id) {
          const modulePath = id.replace(/\\/g, '/');
          if (modulePath.includes('/node_modules/country-state-city/')) {
            return 'location-data';
          }
          if (modulePath.includes('/node_modules/react/') ||
              modulePath.includes('/node_modules/react-dom/') ||
              modulePath.includes('/node_modules/react-router')) {
            return 'vendor';
          }
          if (modulePath.includes('/node_modules/axios/')) {
            return 'axios';
          }
        }
      }
    },
    chunkSizeWarningLimit: 1000
  },
  
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'production')
  },
  
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-router-dom', 'axios']
  },
  
  css: {
    devSourcemap: true
  }
})
