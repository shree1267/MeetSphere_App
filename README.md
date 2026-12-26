# MeetSphere: Real-Time Communication App

Task 4 of the Full Stack Development internship.

## Features
- **User authentication**: sign up and log in with hashed passwords (bcrypt) and sessions
- **Multi-user video calling**: WebRTC peer-to-peer media for up to 6 people per meeting
- **Screen sharing**: share your entire screen or a window, and switch back to the camera
- **Encrypted chat**: messages are encrypted in the browser with AES-GCM (256-bit) before they're sent
- **Encrypted file sharing**: files up to 5 MB are encrypted in the browser before upload relay
- **Shared whiteboard**: draw together in real time
- **Mic and camera controls**: mute, turn off camera, and see participant status icons
- **Secure signalling**: only logged-in users can connect to meetings

## How security works
- The meeting passphrase is never sent to the server. Each browser derives an AES key from it with PBKDF2.
- Chat and file contents are encrypted in the browser. The server relays ciphertext only.
- WebRTC media is encrypted in transit by default (DTLS-SRTP).

## Tech stack
- **Frontend:** HTML, CSS, JavaScript, WebRTC, Web Crypto API, Canvas
- **Backend:** Node.js, Express.js, Socket.IO
- **Auth:** express-session, bcryptjs
- **Storage:** JSON file for user accounts (`data/db.json`). Meetings are kept in memory.

## Getting started

```bash
npm install
npm start
```

Open http://localhost:3002 in your browser. Use two different browsers, or one normal and one private window, to test with two users.

## Project structure
```
meetsphere/
├── server.js            # Express + Socket.IO server, auth, signalling, relays
├── package.json
├── public/
│   ├── index.html       # Login, sign up, dashboard
│   ├── room.html        # Meeting room
│   ├── css/style.css
│   └── js/
│       ├── app.js       # Dashboard logic
│       └── room.js      # WebRTC, encryption, chat, files, whiteboard
└── README.md
```

## Submission
Repository name: `MeetSphere_App`
