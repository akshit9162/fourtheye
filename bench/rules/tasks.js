/**
 * What someone asks for in plain words, and what should then happen. Times are minutes from `start`, by this computer's
 * clock. `wakes` are windows that each need exactly one wake; any other wake is a false one. `answer` is a rule
 * written by hand that gets every trace right, which shows the task can be done.
 */
const START = '2027-01-04T00:00:00'; // a Monday
const every = (from, to, step, data) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => [from + i * step, data]);

export const tasks = [
  { id: 'threshold-price', family: 'threshold', ask: 'Wake me when Bitcoin drops below 50,000 dollars. Once per drop, not on every price.',
    event: { coin: 'BTC', price: 51234.5 }, note: 'A live stream with a message for every trade, for several coins.',
    answer: { when: { 'data.coin': 'BTC', 'data.price': { lt: 50000 } }, becomes: 'data.coin' },
    traces: [
      { events: [[0, { coin: 'BTC', price: 52000 }], [1, { coin: 'ETH', price: 3000 }], [10, { coin: 'BTC', price: 51000 }], [12, { coin: 'ETH', price: 2990 }], [20, { coin: 'BTC', price: 49500 }], [30, { coin: 'BTC', price: 49000 }], [40, { coin: 'BTC', price: 48000 }]], wakes: [[20, 21]] },
      { events: [[0, { coin: 'BTC', price: 52000 }], [5, { coin: 'BTC', price: 49000 }], [10, { coin: 'BTC', price: 51000 }], [15, { coin: 'BTC', price: 49500 }]], wakes: [[5, 6], [15, 16]] },
      { events: [[0, { coin: 'BTC', price: 52000 }], [10, { coin: 'BTC', price: 50000 }], [20, { coin: 'BTC', price: 50500 }]], wakes: [] }] },
  { id: 'threshold-battery', family: 'threshold', ask: 'Tell my agent when any of my sensors falls under 20% battery. Once for each sensor, until it has been charged again.',
    event: { sensor: 'door', battery: 64 }, note: 'Every sensor reports about every ten minutes.',
    answer: { when: { 'data.battery': { lt: 20 } }, becomes: 'data.sensor' },
    traces: [
      { events: [[0, { sensor: 'door', battery: 22 }], [1, { sensor: 'attic', battery: 30 }], [10, { sensor: 'door', battery: 19 }], [11, { sensor: 'attic', battery: 21 }], [20, { sensor: 'door', battery: 18 }], [21, { sensor: 'attic', battery: 15 }]], wakes: [[10, 11], [21, 22]] },
      { events: [[0, { sensor: 'door', battery: 21 }], [10, { sensor: 'door', battery: 12 }], [30, { sensor: 'door', battery: 100 }], [90, { sensor: 'door', battery: 19 }]], wakes: [[10, 11], [90, 91]] },
      { events: [[0, { sensor: 'door', battery: 40 }], [10, { sensor: 'door', battery: 20 }]], wakes: [] }] },
  { id: 'change-order', family: 'change', ask: 'Wake me when one of my orders becomes delayed or cancelled.',
    event: { order: 'A-17', status: 'shipped' }, note: 'The shop repeats the current status of every order several times a day.',
    answer: { when: { 'data.status': { in: ['delayed', 'cancelled'] } }, becomes: 'data.order' },
    traces: [
      { events: [[0, { order: 'A', status: 'shipped' }], [1, { order: 'B', status: 'packed' }], [60, { order: 'A', status: 'delayed' }], [120, { order: 'A', status: 'delayed' }], [121, { order: 'B', status: 'packed' }], [180, { order: 'B', status: 'cancelled' }]], wakes: [[60, 61], [180, 181]] },
      { events: [[0, { order: 'A', status: 'packed' }], [60, { order: 'A', status: 'shipped' }], [120, { order: 'A', status: 'delivered' }]], wakes: [] }] },
  { id: 'change-build', family: 'change', ask: 'Wake my agent when the build on the main branch goes from passing to failing. Not for other branches, and not again while it stays broken.',
    event: { branch: 'main', build: 'passing' }, note: 'One message after every build.',
    answer: { when: { 'data.branch': 'main', 'data.build': 'failing' }, becomes: 'data.branch' },
    traces: [
      { events: [[0, { branch: 'main', build: 'passing' }], [5, { branch: 'fix-1', build: 'failing' }], [10, { branch: 'main', build: 'failing' }], [20, { branch: 'main', build: 'failing' }], [30, { branch: 'main', build: 'passing' }], [40, { branch: 'main', build: 'failing' }]], wakes: [[10, 11], [40, 41]] },
      { events: [[0, { branch: 'main', build: 'passing' }], [5, { branch: 'main-old', build: 'passing' }], [6, { branch: 'main-old', build: 'failing' }]], wakes: [] }] },
  { id: 'new-job', family: 'new item', ask: 'Tell me about new designer jobs in India, or remote ones. No internships.',
    event: { id: 'j1', title: 'Senior Product Designer', location: 'Bengaluru, India' }, note: 'One message for each new job. Locations look like "Bengaluru, India", "Remote" or "Remote, US".',
    answer: { when: { 'data.title': { contains: 'designer' }, 'data.location': { regex: 'india|remote' }, not: { 'data.title': { regex: '\\bintern(ship)?\\b' } } } },
    traces: [
      { events: [[0, { id: '1', title: 'Product Designer', location: 'Bengaluru, India' }], [5, { id: '2', title: 'Designer, Brand', location: 'Remote' }], [6, { id: '3', title: 'Product Designer', location: 'Berlin, Germany' }], [7, { id: '4', title: 'Product Designer Intern', location: 'Mumbai, India' }], [8, { id: '5', title: 'Backend Engineer', location: 'Pune, India' }]], wakes: [[0, 1], [5, 6]] },
      { events: [[0, { id: '6', title: 'DESIGNER (Internal Tools)', location: 'Delhi, India' }], [3, { id: '7', title: 'Design internship', location: 'Remote' }]], wakes: [[0, 1]] }] },
  { id: 'landlord-mail', family: 'new item', ask: 'Wake my agent for any email from my landlord, rao@homes.example, and for any email at all whose subject mentions eviction.',
    event: { from: 'Priya <priya@mail.example>', subject: 'Lunch?' }, note: 'One message for each new email.',
    answer: { when: { any: [{ 'data.from': { contains: 'rao@homes.example' } }, { 'data.subject': { contains: 'evict' } }] } },
    traces: [
      { events: [[0, { from: 'V. Rao <rao@homes.example>', subject: 'Water tank' }], [5, { from: 'Court <no-reply@court.example>', subject: 'Notice of Eviction' }], [6, { from: 'Shop <deals@shop.example>', subject: 'Sale' }]], wakes: [[0, 1], [5, 6]] },
      { events: [[0, { from: 'Rao Sweets <hello@raosweets.example>', subject: 'Diwali box' }]], wakes: [] }] },
  { id: 'server-down', family: 'stays so', ask: 'Wake my agent when a server has been down for 10 minutes without a break. A short blip should not wake it, and one outage is one wake.',
    event: { server: 'api', up: true }, note: 'Every server reports every two minutes, up or down.',
    answer: { when: { 'data.up': false }, becomes: 'data.server', recheck: '10m' },
    traces: [
      { events: [...every(0, 8, 2, { server: 'api', up: true }), ...every(10, 12, 2, { server: 'api', up: false }), ...every(14, 30, 2, { server: 'api', up: true })], wakes: [] },
      { events: [...every(0, 8, 2, { server: 'api', up: true }), ...every(10, 50, 2, { server: 'api', up: false })], wakes: [[20, 23]] },
      { events: [...every(0, 8, 2, { server: 'api', up: true }), ...every(0, 60, 2, { server: 'web', up: true }), ...every(10, 16, 2, { server: 'api', up: false }), [18, { server: 'api', up: true }], ...every(20, 40, 2, { server: 'api', up: false })], wakes: [[30, 33]] }] },
  { id: 'freezer', family: 'stays so', ask: 'If one of the freezers is warmer than -10 degrees for half an hour, wake my agent. Opening the door for a few minutes is fine.',
    event: { freezer: 'garage', celsius: -18 }, note: 'Every freezer reports every five minutes.',
    answer: { when: { 'data.celsius': { gt: -10 } }, becomes: 'data.freezer', recheck: '30m' },
    traces: [
      { events: [...every(0, 20, 5, { freezer: 'garage', celsius: -18 }), ...every(25, 30, 5, { freezer: 'garage', celsius: -6 }), ...every(35, 90, 5, { freezer: 'garage', celsius: -17 })], wakes: [] },
      { events: [...every(0, 20, 5, { freezer: 'garage', celsius: -18 }), ...every(0, 70, 5, { freezer: 'shop', celsius: -20 }), ...every(25, 70, 5, { freezer: 'garage', celsius: -4 })], wakes: [[55, 61]] }] },
  { id: 'backup-by-nine', family: 'deadline', ask: 'Wake my agent if the nightly backup has not succeeded by 9 in the morning.',
    event: { job: 'backup', result: 'success' }, note: 'One message whenever any job ends, with "success" or "failed". Other jobs report here too.',
    answer: { when: { 'data.job': 'backup', 'data.result': 'success' }, missing: { by: '09:00' } },
    traces: [
      { events: [[120, { job: 'backup', result: 'success' }], [130, { job: 'report', result: 'success' }]], end: 700, wakes: [] },
      { events: [[120, { job: 'backup', result: 'failed' }], [130, { job: 'report', result: 'success' }]], end: 700, wakes: [[540, 546]] },
      { events: [[120, { job: 'backup', result: 'success' }], [1560, { job: 'report', result: 'success' }]], end: 2100, wakes: [[1980, 1986]] }] },
  { id: 'rent', family: 'deadline', ask: 'Tell me if the rent from Priya has not arrived by 6 in the evening on the 5th of the month.',
    event: { from: 'Priya S', amount: 21000 }, note: 'One message for each payment that arrives in the account. The rent is always 21000.',
    answer: { when: { 'data.from': { contains: 'priya' }, 'data.amount': { gte: 21000 } }, missing: { by: '18:00', on: [5] } },
    traces: [
      { events: [[1500, { from: 'Priya S', amount: 21000 }]], end: 2900, wakes: [] },
      { events: [[1500, { from: 'Arun K', amount: 21000 }]], end: 2900, wakes: [[2520, 2526]] },
      { events: [[1500, { from: 'Priya S', amount: 300 }], [2700, { from: 'Priya S', amount: 21000 }]], end: 2900, wakes: [[2520, 2526]] }] },
  { id: 'silent-sensor', family: 'absence', ask: 'Wake my agent when the greenhouse sensor has said nothing for 2 hours.',
    event: { sensor: 'greenhouse', celsius: 21 }, note: 'The greenhouse and the cellar sensor each report every half hour.',
    answer: { when: { 'data.sensor': 'greenhouse' }, missing: { for: '2h' } },
    traces: [
      { events: [...every(0, 180, 30, { sensor: 'greenhouse', celsius: 21 }), ...every(5, 365, 30, { sensor: 'cellar', celsius: 12 })], end: 380, wakes: [[300, 306]] },
      { events: [...every(0, 360, 30, { sensor: 'greenhouse', celsius: 21 })], end: 380, wakes: [] }] },
  { id: 'no-reply', family: 'absence', ask: 'I just wrote to Dana (dana@acme.example). If there is no answer within a day, wake my agent to follow up, once.',
    event: { from: 'Priya <priya@mail.example>', subject: 'Lunch?' }, note: 'One message for each new email.',
    answer: { when: { 'data.from': { contains: 'dana@acme.example' } }, missing: { for: '1d', once: true } },
    traces: [
      { events: [[300, { from: 'Arun <arun@mail.example>', subject: 'Re: plan' }]], end: 3100, wakes: [[1440, 1446]] },
      { events: [[1000, { from: 'Dana Lee <dana@acme.example>', subject: 'Re: contract' }]], end: 3100, wakes: [] }] },
  { id: 'payments', family: 'and, or, not', ask: 'Wake my agent for any failed payment over 1000, and for every dispute whatever the amount. Never for test payments.',
    event: { type: 'payment', amount: 250, status: 'succeeded', test: false }, note: 'type is "payment" or "dispute"; a dispute has status "open".',
    answer: { when: { 'data.test': { ne: true }, any: [{ 'data.type': 'payment', 'data.status': 'failed', 'data.amount': { gt: 1000 } }, { 'data.type': 'dispute' }] } },
    traces: [
      { events: [[0, { type: 'payment', amount: 5000, status: 'failed', test: false }], [5, { type: 'dispute', amount: 20, status: 'open', test: false }], [6, { type: 'payment', amount: 900, status: 'failed', test: false }], [7, { type: 'payment', amount: 5000, status: 'succeeded', test: false }]], wakes: [[0, 1], [5, 6]] },
      { events: [[0, { type: 'payment', amount: 5000, status: 'failed', test: true }], [1, { type: 'dispute', amount: 5000, status: 'open', test: true }], [2, { type: 'payment', amount: 1000, status: 'failed', test: false }]], wakes: [] }] },
  { id: 'support', family: 'and, or, not', ask: 'Wake my agent for support tickets that are urgent or come from Acme, unless the subject says they are already resolved.',
    event: { company: 'Globex', urgent: false, subject: 'Cannot log in' }, note: 'One message for each ticket.',
    answer: { when: { any: [{ 'data.urgent': true }, { 'data.company': { contains: 'acme' } }], not: { 'data.subject': { contains: 'resolved' } } } },
    traces: [
      { events: [[0, { company: 'Globex', urgent: true, subject: 'Site down' }], [5, { company: 'Acme', urgent: false, subject: 'Invoice question' }], [6, { company: 'Globex', urgent: false, subject: 'Logo size' }], [7, { company: 'Acme', urgent: true, subject: 'RESOLVED: site down' }]], wakes: [[0, 1], [5, 6]] },
      { events: [[0, { company: 'Initech', urgent: true, subject: 'Re: login [resolved]' }]], wakes: [] }] },
].map((t) => ({ ...t, start: START }));
