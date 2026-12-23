const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mulberryApp', Object.freeze({
  getAuthState: () => ipcRenderer.invoke('auth:get-state'),
  setupAdmin: (input) => ipcRenderer.invoke('auth:setup-admin', input),
  login: (input) => ipcRenderer.invoke('auth:login', input),
  logout: () => ipcRenderer.invoke('auth:logout'),
  getSnapshot: () => ipcRenderer.invoke('app:get-snapshot'),
  createOrder: (input) => ipcRenderer.invoke('orders:create', input),
  adjustStock: (input) => ipcRenderer.invoke('stock:adjust', input),
  receivePayment: (input) => ipcRenderer.invoke('orders:receive-payment', input)
}));
