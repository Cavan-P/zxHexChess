// Which seat this browser holds, so a refresh or a dropped connection can take it back.
//
// The tab's own copy (sessionStorage) survives a refresh. The shared copy (localStorage) covers
// closing the tab and coming back later, and is only used if no other tab has the seat open.
const KEY = 'qrs.seat'

const read = store => { try { return JSON.parse(window[store].getItem(KEY)) } catch(e){ return null } }
const write = (store, seat) => { try { window[store].setItem(KEY, JSON.stringify(seat)) } catch(e){} }
const remove = store => { try { window[store].removeItem(KEY) } catch(e){} }

export const currentSeat = ({ includeOtherTabs = false } = {}) => {
    const mine = read('sessionStorage')
    if(mine || !includeOtherTabs) return mine
    const shared = read('localStorage')
    return shared && { ...shared, onlyIfVacant: true }
}

export const saveSeat = seat => {
    write('sessionStorage', seat)
    write('localStorage', seat)
}

export const forgetSeat = ({ thisTabOnly = false } = {}) => {
    const mine = read('sessionStorage')
    remove('sessionStorage')
    // Leave the shared copy alone if it belongs to a game in another tab.
    if(!thisTabOnly && mine && read('localStorage')?.token == mine.token) remove('localStorage')
}
