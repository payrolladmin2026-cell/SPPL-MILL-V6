import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyC6LxUTiBpp3zhNYVzyfaCUM7m_33IE704",
  authDomain: "sppl-mill-v6.firebaseapp.com",
  databaseURL: "https://sppl-mill-v6-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "sppl-mill-v6",
  storageBucket: "sppl-mill-v6.firebasestorage.app",
  messagingSenderId: "485049478048",
  appId: "1:485049478048:web:207200fb3bbb3afe8bd2c5"
};

const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
