const mineflayer = require('mineflayer')

const bot = mineflayer.createBot({
  host: 'play.desmp.nl',
  port: 25565,
  auth: 'microsoft',
  username: 'simonnnn208'
})

let inSmp = false

// 1. Zodra de bot in de lobby joint
bot.once('spawn', () => {
  console.log('Ingelogd in de lobby. Navigeren naar SMP...')

  setTimeout(() => {
    // Probeer eerst het directe commando (indien ondersteund)
    bot.chat('/smp')

    // Als backup: gebruik het kompas uit slot 0
    bot.setQuickBarSlot(0)
    bot.activateItem()
  }, 2000)
})

// 2. Klik in de kompas GUI als die opent
bot.on('windowOpen', async (window) => {
  if (inSmp) return // Voorkom dat de bot opnieuw klikt als hij al in de SMP is

  console.log('Lobby menu geopend, klikken op SMP...')
  const smpItem = window.slots.find(item => item && item.displayName && item.displayName.toLowerCase().includes('smp'))

  if (smpItem) {
    await bot.clickWindow(smpItem.slot, 0, 0)
  } else {
    // Klik op het standaard SMP slot (bijv. slot 11) als het item niet op naam wordt herkend
    await bot.clickWindow(11, 0, 0)
  }
})

// 3. Zodra de bot naar de SMP verhuist en opnieuw spawned op de SMP-server
bot.on('spawn', () => {
  // We controleren of dit niet het allereerste spawn-moment in de lobby was
  if (!inSmp) {
    inSmp = true
    console.log('Verbonden met SMP! )
