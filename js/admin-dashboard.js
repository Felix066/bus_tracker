// js/admin-dashboard.js

function escapeHTML(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

let busesData = [];
let driverSessions = [];
let adminLogs = [];
let sosAlerts = [];
let authorizedUsers = [];
let allowEveryone = true;
let adminUsername = 'Admin';
let editingDriverForBusId = null; // Tracks which bus row is currently in inline-edit mode

document.addEventListener('DOMContentLoaded', () => {
  const session = JSON.parse(sessionStorage.getItem('adminSession'));
  if (session) adminUsername = session.username;

  loadDashboardData();
  subscribeToRealtime();
  setupFileInputListeners();
});

// --- TABS LOGIC ---
function switchTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(content => {
    content.classList.remove('active');
    content.style.display = 'none';
  });
  
  event.currentTarget.classList.add('active');
  const tabEl = document.getElementById('tab-' + tabId);
  if (tabEl) {
    tabEl.classList.add('active');
    tabEl.style.display = '';
  }
  
  if (tabId === 'analytics') { 
    loadAnalyticsData();
  }
  if (tabId === 'destination') {
    loadDestination();
  }
  if (tabId === 'institution') {
    loadInstitutionData();
  }
}

// --- USER MANAGEMENT DATA ---
async function loadUserManagementData() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;

  try {
    // Load Settings
    const setRes = await fetch(`${BACKEND_URL}/api/admin/settings`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (setRes.ok) {
      const setData = await setRes.json();
      allowEveryone = setData.allow_everyone;
      const toggle = document.getElementById('toggleGlobalAccess');
      const desc = document.getElementById('global-access-desc');
      if (toggle) toggle.checked = allowEveryone;
      if (desc) {
        if (allowEveryone) {
          desc.parentElement.querySelector('h3').innerText = 'Bus Visibility: Allow Everyone';
          desc.innerText = 'Anyone with a Google account can log in and track the bus.';
        } else {
          desc.parentElement.querySelector('h3').innerText = 'Bus Visibility: Restricted';
          desc.innerText = 'Only users in the Authorized Users list below can log in and view buses.';
        }
      }
    }

    // Load Users
    const usrRes = await fetch(`${BACKEND_URL}/api/admin/authorized-users`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (usrRes.ok) {
      const usrData = await usrRes.json();
      authorizedUsers = usrData.users || [];
      renderUsersTable();
    }
  } catch (err) {
    console.warn("Failed to load user management data", err);
  }
}

async function toggleAccessMode() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  const toggle = document.getElementById('toggleGlobalAccess');
  const newMode = toggle.checked;

  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ allow_everyone: newMode })
    });
    
    if (res.ok) {
      allowEveryone = newMode;
      const desc = document.getElementById('global-access-desc');
      if (desc) {
        if (allowEveryone) {
          desc.parentElement.querySelector('h3').innerText = 'Bus Visibility: Allow Everyone';
          desc.innerText = 'Anyone with a Google account can log in and track the bus.';
        } else {
          desc.parentElement.querySelector('h3').innerText = 'Bus Visibility: Restricted';
          desc.innerText = 'Only users in the Authorized Users list below can log in and view buses.';
        }
      }
      await logAdminAction(`Changed Global Access Mode to: ${newMode ? 'Allow Everyone' : 'Restricted'}`);
    } else {
      toggle.checked = !newMode; // revert
      alert("Failed to update access mode.");
    }
  } catch (err) {
    toggle.checked = !newMode; // revert
    console.error(err);
  }
}

function renderUsersTable() {
  const tbody = document.getElementById('users-table-body');
  if (!tbody) return;
  tbody.innerHTML = '';
  
  const searchTerm = (document.getElementById('filterUsers').value || '').toLowerCase();
  const filteredUsers = authorizedUsers.filter(u => 
    (u.email || '').toLowerCase().includes(searchTerm) || 
    (u.added_by || '').toLowerCase().includes(searchTerm)
  );

  if (filteredUsers.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 40px; color: #888;">No users found. Add one above.</td></tr>`;
    return;
  }

  filteredUsers.forEach(user => {
    const tr = document.createElement('tr');
    
    // Email
    const tdEmail = document.createElement('td');
    tdEmail.setAttribute('data-label', 'Email Address');
    tdEmail.style.fontWeight = '600';
    tdEmail.textContent = user.email;
    tr.appendChild(tdEmail);

    // Date
    const tdDate = document.createElement('td');
    tdDate.setAttribute('data-label', 'Date Added');
    const d = new Date(user.created_at);
    tdDate.textContent = d.toLocaleDateString();
    tdDate.style.color = 'var(--text-muted)';
    tdDate.style.fontSize = '13px';
    tr.appendChild(tdDate);

    // Added By
    const tdAddedBy = document.createElement('td');
    tdAddedBy.setAttribute('data-label', 'Added By');
    const badge = document.createElement('span');
    badge.style.background = 'rgba(37,99,235,0.1)';
    badge.style.color = 'var(--accent)';
    badge.style.padding = '4px 10px';
    badge.style.borderRadius = '12px';
    badge.style.fontSize = '12px';
    badge.style.fontWeight = '700';
    badge.textContent = user.added_by;
    tdAddedBy.appendChild(badge);
    tr.appendChild(tdAddedBy);

    // Action
    const tdAction = document.createElement('td');
    tdAction.setAttribute('data-label', 'Action');
    tdAction.style.textAlign = 'right';
    const btnRem = document.createElement('button');
    btnRem.className = 'btn-icon btn-remove';
    btnRem.title = 'Remove User';
    btnRem.style.marginLeft = 'auto';
    btnRem.onclick = () => deleteAuthorizedUser(user.id, user.email);
    btnRem.innerHTML = '<i class="fas fa-trash"></i>';
    tdAction.appendChild(btnRem);
    tr.appendChild(tdAction);

    tbody.appendChild(tr);
  });
}

function filterUsers() {
  renderUsersTable();
}

async function addAuthorizedUser() {
  const input = document.getElementById('inpNewUserEmail');
  const email = input.value.trim().toLowerCase();
  
  if (!email) return alert("Please enter an email address.");
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) return alert("Please enter a valid email address.");

  if (authorizedUsers.find(u => u.email === email)) {
    return alert("This email is already authorized.");
  }

  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/authorized-users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ email })
    });

    if (res.ok) {
      input.value = '';
      await logAdminAction(`Added authorized user: ${email}`);
      loadUserManagementData();
    } else {
      const errData = await res.json();
      alert("Error adding user: " + (errData.error || "Unknown error"));
    }
  } catch (err) {
    console.error(err);
    alert("Network error. Could not add user.");
  }
}

async function deleteAuthorizedUser(id, email) {
  if (!confirm(`Are you sure you want to remove access for ${email}?`)) return;
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/authorized-users/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });

    if (res.ok) {
      await logAdminAction(`Removed authorized user: ${email}`);
      loadUserManagementData();
    } else {
      const errData = await res.json();
      alert("Error removing user: " + (errData.error || "Unknown error"));
    }
  } catch (err) {
    console.error(err);
    alert("Network error. Could not remove user.");
  }
}

function setupFileInputListeners() {
  document.getElementById('inpBusPhoto').addEventListener('change', function(e) {
    handleFileInputChange(e.target, 'busPhotoPreview', 'btnRemoveBusPhoto');
  });
  document.getElementById('inpDriverPhoto').addEventListener('change', function(e) {
    handleFileInputChange(e.target, 'driverPhotoPreview', 'btnRemoveDriverPhoto');
  });
}

function handleFileInputChange(input, previewId, removeBtnId) {
  const file = input.files[0];
  if (file) {
    const reader = new FileReader();
    reader.onload = function(e) {
      document.getElementById(previewId).src = e.target.result;
      document.getElementById(previewId).style.display = 'block';
      document.getElementById(removeBtnId).style.display = 'inline-block';
    }
    reader.readAsDataURL(file);
  } else {
    document.getElementById(previewId).style.display = 'none';
    document.getElementById(removeBtnId).style.display = 'none';
  }
}

// --- LOAD DATA ---
async function loadDashboardData() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;

  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/dashboard-data`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        busesData = data.buses || [];
        driverSessions = data.sessions || [];
        adminLogs = data.logs || [];
        sosAlerts = data.sosAlerts || [];
      }
    }
  } catch (err) {
    console.warn("Failed to load dashboard data from backend", err);
  }

  updateStatsCards();
  renderBusTable();
  renderAdminLogs();
  checkSOSAlerts();
}

function updateStatsCards() {
  if (document.getElementById('stat-total-buses')) {
    document.getElementById('stat-total-buses').innerText = busesData.length;
    
    const activeDriversCount = driverSessions.filter(s => {
      const mins = Math.round((new Date() - new Date(s.last_seen)) / 60000);
      return s.is_online && mins <= 5;
    }).length;
    
    document.getElementById('stat-active-drivers').innerText = activeDriversCount;
    
    const uniqueRoutes = new Set(busesData.map(b => b.route_name).filter(Boolean));
    document.getElementById('stat-routes').innerText = uniqueRoutes.size;
  }
}

// --- RENDER BUS TABLE ---
function renderBusTable() {
  const tbody = document.getElementById('bus-table-body');
  if (!tbody) return;
  tbody.innerHTML = '';
  
  // Search filtering
  const searchTerm = ((document.getElementById('filterFleet')?.value) || '').toLowerCase();

  const filteredBuses = busesData.filter(b => 
    (b.id || '').toLowerCase().includes(searchTerm) || 
    (b.driver_name || '').toLowerCase().includes(searchTerm) ||
    (b.route_name || '').toLowerCase().includes(searchTerm)
  );

  if (filteredBuses.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 40px; color: #888;">No buses found. Add one to get started!</td></tr>`;
    return;
  }

  filteredBuses.forEach(bus => {
    // Normalize bus ID
    const busNorm = String(bus.id || '').replace(/^Bus\s*/i, '').trim();
    
    const sessionsForBus = driverSessions
      .filter(s => String(s.bus_id || '').replace(/^Bus\s*/i, '').trim() === busNorm)
      .sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen));
      
    const session = sessionsForBus.length > 0 ? sessionsForBus[0] : null;
    const isOnline = session && session.is_online;
    
    // Status Logic
    let statusText = 'Offline';
    let statusClass = 'status-offline';
    let lastSeenStr = '';
    
    if (session) {
      const mins = Math.round((new Date() - new Date(session.last_seen)) / 60000);
      
      if (isOnline && mins <= 5) {
        statusText = 'Active';
        statusClass = 'status-active';
      } else if (mins < 60) {
        statusText = 'Idle';
        statusClass = 'status-idle';
      }
      
      if (session.last_seen && (statusText !== 'Active')) {
        let formattedTime = '';
        const hours = Math.floor(mins / 60);
        const days = Math.floor(hours / 24);
        const months = Math.floor(days / 30);
        const years = Math.floor(days / 365);
        
        if (years > 0) formattedTime = `${years}y ago`;
        else if (months > 0) formattedTime = `${months}mo ago`;
        else if (days > 0) formattedTime = `${days}d ago`;
        else if (hours > 0) formattedTime = `${hours}h ago`;
        else formattedTime = `${mins}m ago`;

        if (formattedTime) {
          lastSeenStr = '(' + formattedTime + ')';
        }
      }
    }

    const tr = document.createElement('tr');
    
    const localBusPhoto = localStorage.getItem(`bus_photo_${bus.id}`) || bus.bus_photo_url;

    // Cell 1
    const td1 = document.createElement('td');
    td1.setAttribute('data-label', 'Bus ID');
    const div1 = document.createElement('div');
    div1.className = 'bus-id-cell';
    if (localBusPhoto) {
      const img = document.createElement('img');
      img.src = localBusPhoto;
      img.style.width = '40px';
      img.style.height = '40px';
      img.style.borderRadius = '10px';
      img.style.objectFit = 'cover';
      div1.appendChild(img);
    } else {
      const busIcon = document.createElement('div');
      busIcon.className = 'bus-icon';
      busIcon.innerHTML = '<i class="fas fa-bus"></i>';
      div1.appendChild(busIcon);
    }
    const idInfo = document.createElement('div');
    const idSpan = document.createElement('div');
    idSpan.style.fontWeight = '700';
    idSpan.textContent = bus.id;
    const routeSpan = document.createElement('div');
    routeSpan.style.fontSize = '12px';
    routeSpan.style.color = 'var(--text-muted)';
    routeSpan.style.marginTop = '2px';
    routeSpan.textContent = bus.route_name || 'No Route';
    idInfo.appendChild(idSpan);
    idInfo.appendChild(routeSpan);
    div1.appendChild(idInfo);
    td1.appendChild(div1);
    tr.appendChild(td1);

    // Cell 2
    const td2 = document.createElement('td');
    td2.setAttribute('data-label', 'Assigned Driver');
    if (editingDriverForBusId === bus.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'inline-input';
      input.id = 'inlineDriver_' + bus.id;
      input.value = bus.driver_name || '';
      input.placeholder = 'Enter driver name';
      const btn = document.createElement('button');
      btn.className = 'btn-inline-save';
      btn.textContent = 'Save';
      btn.onclick = () => saveInlineDriver(bus.id);
      td2.appendChild(input);
      td2.appendChild(btn);
    } else {
      const div2 = document.createElement('div');
      div2.className = 'driver-name-display';
      div2.onclick = () => enableInlineEdit(bus.id);
      
      const localDriverPhoto = localStorage.getItem(`driver_photo_${bus.id}`) || bus.driver_photo_url;
      if (localDriverPhoto) {
        const dImg = document.createElement('img');
        dImg.src = localDriverPhoto;
        dImg.style.width = '24px';
        dImg.style.height = '24px';
        dImg.style.borderRadius = '50%';
        dImg.style.objectFit = 'cover';
        dImg.style.marginRight = '8px';
        div2.appendChild(dImg);
      } else {
        const dIcon = document.createElement('i');
        dIcon.className = 'fas fa-user-circle';
        dIcon.style.marginRight = '8px';
        dIcon.style.color = 'var(--text-muted)';
        dIcon.style.opacity = '1';
        dIcon.style.fontSize = '16px';
        div2.appendChild(dIcon);
      }
      
      if (bus.driver_name) {
        const dName = document.createElement('span');
        dName.textContent = bus.driver_name;
        div2.appendChild(dName);
      } else {
        const spanEmpty = document.createElement('span');
        spanEmpty.style.color = 'var(--text-muted)';
        spanEmpty.style.fontStyle = 'italic';
        spanEmpty.textContent = 'Unassigned';
        div2.appendChild(spanEmpty);
      }
      const iPen = document.createElement('i');
      iPen.className = 'fas fa-pen';
      div2.appendChild(iPen);
      td2.appendChild(div2);
    }
    tr.appendChild(td2);

    // Phone Cell
    const tdPhone = document.createElement('td');
    tdPhone.setAttribute('data-label', 'Phone Number');
    tdPhone.style.fontSize = '13px';
    tdPhone.style.color = 'var(--text-muted)';
    if (bus.driver_phone) {
      tdPhone.textContent = bus.driver_phone;
    } else {
      tdPhone.textContent = 'Not Provided';
      tdPhone.style.fontStyle = 'italic';
    }
    tr.appendChild(tdPhone);

    // Cell 3
    const td3 = document.createElement('td');
    td3.setAttribute('data-label', 'Status');
    const pill = document.createElement('div');
    pill.className = 'status-pill ' + statusClass;
    const dot = document.createElement('div');
    dot.className = 'dot';
    const spanStatus = document.createElement('span');
    spanStatus.textContent = statusText;
    pill.appendChild(dot);
    pill.appendChild(spanStatus);
    if (lastSeenStr) {
      const spanLast = document.createElement('span');
      spanLast.style.fontSize = '10px';
      spanLast.style.opacity = '0.8';
      spanLast.style.marginLeft = '4px';
      spanLast.textContent = lastSeenStr;
      pill.appendChild(spanLast);
    }
    td3.appendChild(pill);
    tr.appendChild(td3);

    // Cell 4
    const td4 = document.createElement('td');
    td4.setAttribute('data-label', 'Actions');
    td4.style.textAlign = 'right';
    const div4 = document.createElement('div');
    div4.className = 'actions-cell';
    div4.style.justifyContent = 'flex-end';
    
    // Chat button for Admin
    const btnChat = document.createElement('button');
    btnChat.className = 'btn-icon btn-edit-row'; // Use same styling as edit
    btnChat.style.color = '#6366f1'; // Indigo color to distinguish
    btnChat.title = 'View Chat';
    btnChat.onclick = () => openAdminChat(bus.id);
    const iChat = document.createElement('i');
    iChat.className = 'fas fa-comments';
    btnChat.appendChild(iChat);

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn-icon btn-edit-row';
    btnEdit.title = 'Edit Bus Details';
    btnEdit.onclick = () => openMasterModal(bus.id);
    const iCog = document.createElement('i');
    iCog.className = 'fas fa-cog';
    btnEdit.appendChild(iCog);
    
    const btnRem = document.createElement('button');
    btnRem.className = 'btn-icon btn-remove';
    btnRem.title = 'Remove Bus';
    btnRem.onclick = () => deleteBus(bus.id);
    const iTrash = document.createElement('i');
    iTrash.className = 'fas fa-trash';
    btnRem.appendChild(iTrash);
    
    div4.appendChild(btnChat);
    div4.appendChild(btnEdit);
    div4.appendChild(btnRem);
    td4.appendChild(div4);
    tr.appendChild(td4);
    tbody.appendChild(tr);
  });
}

function filterBuses() {
  renderPagination();
}

// ----------------------------------------------------------------------------
// ADMIN CHAT INTEGRATION
// ----------------------------------------------------------------------------
function openAdminChat(busId) {
  if (typeof initChat === 'function') {
    // If chat panel is closed, open it. If it's already open for a DIFFERENT bus, 
    // we need to re-init. If it's open for the SAME bus, just toggle.
    if (!document.getElementById('chat-panel') || document.getElementById('chat-panel').style.display === 'none') {
      initChat(busId, 'admin');
      toggleChat();
    } else {
      // It's open. Is it the same bus?
      if (window.currentChatBusId !== busId) {
        initChat(busId, 'admin'); // Switch bus without closing
      } else {
        toggleChat(); // Close it
      }
    }
  } else {
    console.error("chat.js is not loaded");
  }
}

// ----------------------------------------------------------------------------
// INLINE EDITING
// ----------------------------------------------------------------------------
function enableInlineEdit(busId) {
  editingDriverForBusId = busId;
  renderBusTable();
  // Focus the input
  setTimeout(() => {
    const input = document.getElementById(`inlineDriver_${busId}`);
    if (input) input.focus();
  }, 50);
}

async function saveInlineDriver(busId) {
  const input = document.getElementById(`inlineDriver_${busId}`);
  if (!input) return;
  const newName = input.value.trim();

  // Update via backend API
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  const res = await fetch(`${BACKEND_URL}/api/admin/buses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    body: JSON.stringify({ id: busId, isNew: false, busPayload: { driver_name: newName } })
  });
  
  if (!res.ok) {
    const errData = await res.json();
    alert("Error updating driver: " + errData.error);
  } else {
    await logAdminAction(`Updated assigned driver for ${busId} to "${newName}"`);
    editingDriverForBusId = null; // Exit edit mode
    loadDashboardData(); // Refetch and re-render
  }
}

// --- MASTER MODAL ---
function openMasterModal(busId = null) {
  const modal = document.getElementById('masterModal');
  modal.classList.remove('hidden');
  
  // Clear inputs
  document.getElementById('inpBusName').value = '';
  document.getElementById('inpRoute').value = '';
  document.getElementById('inpPlate').value = '';
  document.getElementById('inpBusPhoto').value = '';
  document.getElementById('busPhotoPreview').style.display = 'none';
  document.getElementById('btnRemoveBusPhoto').style.display = 'none';
  document.getElementById('inpDriverPhoto').value = '';
  document.getElementById('driverPhotoPreview').style.display = 'none';
  document.getElementById('btnRemoveDriverPhoto').style.display = 'none';
  document.getElementById('inpDriverName').value = '';
  document.getElementById('inpDriverPhone').value = '';
  document.getElementById('inpDriverUser').value = '';
  document.getElementById('inpDriverPass').value = '';

  if (busId) {
    document.getElementById('modalTitle').innerText = `Edit ${busId}`;
    document.getElementById('isNewBus').value = 'false';
    document.getElementById('editBusId').value = busId;
    document.getElementById('inpBusName').disabled = true;
    
    const bus = busesData.find(b => b.id === busId);
    if (bus) {
      document.getElementById('inpBusName').value = bus.id;
      document.getElementById('inpRoute').value = bus.route_name || '';
      document.getElementById('inpPlate').value = bus.number_plate || '';
      document.getElementById('inpDriverName').value = bus.driver_name || '';
      document.getElementById('inpDriverPhone').value = bus.driver_phone || '';
    }

    const busPhotoUrl = localStorage.getItem(`bus_photo_${busId}`) || (bus && bus.bus_photo_url);
    if (busPhotoUrl) {
      document.getElementById('busPhotoPreview').src = busPhotoUrl;
      document.getElementById('busPhotoPreview').style.display = 'block';
      document.getElementById('btnRemoveBusPhoto').style.display = 'inline-block';
    }
    const driverPhotoUrl = localStorage.getItem(`driver_photo_${busId}`) || (bus && bus.driver_photo_url);
    if (driverPhotoUrl) {
      document.getElementById('driverPhotoPreview').src = driverPhotoUrl;
      document.getElementById('driverPhotoPreview').style.display = 'block';
      document.getElementById('btnRemoveDriverPhoto').style.display = 'inline-block';
    }
  } else {
    document.getElementById('modalTitle').innerText = 'Add New Bus';
    document.getElementById('isNewBus').value = 'true';
    document.getElementById('editBusId').value = '';
    document.getElementById('inpBusName').disabled = false;
  }
}

function closeMasterModal() {
  document.getElementById('masterModal').classList.add('hidden');
}

// --- SAVE BUS & UPLOAD ---
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function removePhoto(type) {
  const busId = document.getElementById('editBusId').value;
  if (!busId) {
    if (type === 'bus') {
      document.getElementById('inpBusPhoto').value = '';
      document.getElementById('busPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveBusPhoto').style.display = 'none';
    } else {
      document.getElementById('inpDriverPhoto').value = '';
      document.getElementById('driverPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveDriverPhoto').style.display = 'none';
    }
    return;
  }
  
  const hasLocalPhoto = localStorage.getItem(`${type}_photo_${busId}`);
  const bus = busesData.find(b => b.id === busId);
  const hasDbPhoto = bus && (type === 'bus' ? bus.bus_photo_url : bus.driver_photo_url);

  if (!hasLocalPhoto && !hasDbPhoto) {
    if (type === 'bus') {
      document.getElementById('inpBusPhoto').value = '';
      document.getElementById('busPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveBusPhoto').style.display = 'none';
    } else {
      document.getElementById('inpDriverPhoto').value = '';
      document.getElementById('driverPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveDriverPhoto').style.display = 'none';
    }
    return;
  }

  if (confirm(`Are you sure you want to delete this ${type} photo permanently?`)) {
    localStorage.removeItem(`${type}_photo_${busId}`);
    const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
    if (type === 'bus') {
      fetch(`${BACKEND_URL}/api/admin/buses`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` }, body: JSON.stringify({ id: busId, isNew: false, busPayload: { bus_photo_url: null } }) });
      document.getElementById('inpBusPhoto').value = '';
      document.getElementById('busPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveBusPhoto').style.display = 'none';
    } else {
      fetch(`${BACKEND_URL}/api/admin/buses`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` }, body: JSON.stringify({ id: busId, isNew: false, busPayload: { driver_photo_url: null } }) });
      document.getElementById('inpDriverPhoto').value = '';
      document.getElementById('driverPhotoPreview').style.display = 'none';
      document.getElementById('btnRemoveDriverPhoto').style.display = 'none';
    }
    loadDashboardData();
  }
}

async function saveMasterBus() {
  const btnSave = document.getElementById('btnSaveBus');
  btnSave.innerText = 'Saving...';
  btnSave.disabled = true;

  try {
    const isNew = document.getElementById('isNewBus').value === 'true';
    const busId = document.getElementById('inpBusName').value.trim();
    
    if (!busId) throw new Error("Bus Name / ID is required.");

    // Files
    const busFile = document.getElementById('inpBusPhoto').files[0];
    const driverFile = document.getElementById('inpDriverPhoto').files[0];

    const MAX_SIZE = 5 * 1024 * 1024; // 5MB
    if (busFile && busFile.size > MAX_SIZE) {
      throw new Error("Bus photo is too large. Maximum size is 5MB.");
    }
    if (driverFile && driverFile.size > MAX_SIZE) {
      throw new Error("Driver photo is too large. Maximum size is 5MB.");
    }

    let busDataUrl = localStorage.getItem(`bus_photo_${busId}`);
    let driverDataUrl = localStorage.getItem(`driver_photo_${busId}`);

    if (busFile) {
      busDataUrl = await fileToDataUrl(busFile);
      try {
        localStorage.setItem(`bus_photo_${busId}`, busDataUrl);
      } catch (e) {
        console.warn("Could not save bus photo to localStorage (quota exceeded).");
      }
    }
    if (driverFile) {
      driverDataUrl = await fileToDataUrl(driverFile);
      try {
        localStorage.setItem(`driver_photo_${busId}`, driverDataUrl);
      } catch (e) {
        console.warn("Could not save driver photo to localStorage (quota exceeded).");
      }
    }

    const busPayload = {
      route_name: document.getElementById('inpRoute').value.trim(),
      number_plate: document.getElementById('inpPlate').value.trim(),
      driver_name: document.getElementById('inpDriverName').value.trim(),
      driver_phone: document.getElementById('inpDriverPhone').value.trim()
    };

    // Add photos to payload if they exist so they save to the database
    if (busDataUrl) busPayload.bus_photo_url = busDataUrl;
    if (driverDataUrl) busPayload.driver_photo_url = driverDataUrl;

    const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
    const busRes = await fetch(`${BACKEND_URL}/api/admin/buses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ id: busId, isNew, busPayload })
    });

    if (!busRes.ok) {
      let errorMsg = "An unknown error occurred during save.";
      try {
        const errData = await busRes.json();
        errorMsg = errData.error;
      } catch (parseErr) {
        if (busRes.status === 413) errorMsg = "The uploaded photos are too large for the server to process.";
        else errorMsg = `Server returned status ${busRes.status}`;
      }
      throw new Error("Save Error: " + errorMsg);
    }

    if (isNew) {
      await logAdminAction(`Added new bus: ${busId}`);
    } else {
      await logAdminAction(`Updated details for bus: ${busId}`);
    }

    // Driver Credentials
    const username = document.getElementById('inpDriverUser').value.trim();
    const password = document.getElementById('inpDriverPass').value.trim();

    if (username) {
      if (!isNew && !password) {
        // If it's not a new bus and no password provided, credentials remain unchanged
      }
      
      if (password) {
        // Register driver via secure backend API
        const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
        const driverRes = await fetch(`${BACKEND_URL}/api/auth/register-driver`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ username, password, busId })
        });
        
        if (!driverRes.ok) {
          const errData = await driverRes.json();
          console.warn("Driver creation issue:", errData.error);
        }
      }
    }

    closeMasterModal();
    loadDashboardData();
  } catch (err) {
    alert(err.message);
  } finally {
    btnSave.innerText = 'Save Bus';
    btnSave.disabled = false;
  }
}

async function deleteBus(busId) {
  if (!confirm(`Are you absolutely sure you want to remove ${busId}? This will remove driver assignments as well.`)) return;
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  const res = await fetch(`${BACKEND_URL}/api/admin/buses/${busId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!res.ok) {
    const errData = await res.json();
    alert("Error deleting bus: " + errData.error);
    return;
  }
  localStorage.removeItem(`bus_photo_${busId}`);
  localStorage.removeItem(`driver_photo_${busId}`);
  await logAdminAction(`Removed bus: ${busId}`);
  loadDashboardData();
}

// --- ADMIN LOGS ---
async function clearAdminLogs() {
  if (!confirm("Are you sure you want to clear all admin logs?")) return;
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  const res = await fetch(`${BACKEND_URL}/api/admin/logs`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!res.ok) {
    const errData = await res.json();
    alert("Error clearing logs: " + errData.error);
  } else {
    adminLogs = [];
    renderAdminLogs();
  }
}

async function logAdminAction(actionText) {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  await fetch(`${BACKEND_URL}/api/admin/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    body: JSON.stringify({ action_text: actionText })
  });
}

function renderAdminLogs() {
  const logList = document.getElementById('log-list');
  logList.innerHTML = '';
  if (adminLogs.length === 0) {
    logList.innerHTML = '<div style="color:#888;">No recent activity.</div>';
    return;
  }
  adminLogs.forEach(log => {
    const d = new Date(log.created_at);
    const timeStr = d.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
    const div = document.createElement('div');
    div.className = 'log-item';
    
    const span1 = document.createElement('span');
    span1.className = 'log-action';
    const strong = document.createElement('strong');
    strong.textContent = log.admin_username;
    span1.appendChild(strong);
    span1.appendChild(document.createTextNode(': ' + log.action_text));
    
    const span2 = document.createElement('span');
    span2.className = 'log-time';
    span2.textContent = d.toLocaleDateString() + ' ' + timeStr;
    
    div.appendChild(span1);
    div.appendChild(span2);
    logList.appendChild(div);
  });
}

// --- SOS ALERTS ---
function checkSOSAlerts() {
  const badge = document.getElementById('sos-badge');
  if (!badge) return;
  
  const uniqueBuses = [...new Set(sosAlerts.map(s => s.bus_id))];
  if (uniqueBuses.length > 0) {
    badge.style.display = 'block';
    badge.innerText = uniqueBuses.length;
  } else {
    badge.style.display = 'none';
  }
}

// --- REALTIME ---
function subscribeToRealtime() {
  if (!window.supabase) return;
  supabase.channel('admin-master-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'buses' }, () => {
      // Don't auto-reload data if currently inline editing, could lose focus
      if (!editingDriverForBusId) loadDashboardData();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_sessions' }, () => {
      if (!editingDriverForBusId) loadDashboardData();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'admin_logs' }, () => {
      if (!editingDriverForBusId) loadDashboardData();
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'sos_alerts' }, (payload) => {
      // Immediately push to local array and update badge without requiring a full reload
      if (payload.new && payload.new.status === 'active') {
        sosAlerts.push(payload.new);
        checkSOSAlerts();
        // Flash the SOS banner if it exists
        const sosBanner = document.getElementById('sos-banner');
        if (sosBanner) {
          sosBanner.style.display = 'block';
          sosBanner.textContent = `🚨 EMERGENCY SOS from ${payload.new.bus_id || 'Unknown Bus'}! Click bell to respond.`;
        }
      }
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sos_alerts' }, () => {
      if (!editingDriverForBusId) loadDashboardData();
    })
    .subscribe();
}

async function loadAnalyticsData() {
  const tableBody = document.getElementById('analytics-table-body');
  if (!tableBody) return;
  
  tableBody.innerHTML = '<tr><td colspan="5" style="text-align: center; padding: 32px; color: var(--text-muted);">Loading analytics data...</td></tr>';
  
  try {
    const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
    const res = await fetch(`${BACKEND_URL}/api/analytics`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    if (!res.ok) throw new Error('Failed to load analytics');
    const data = await res.json();
    
    if (data.history && data.history.length > 0) {
      tableBody.innerHTML = '';
      data.history.forEach(item => {
        const start = item.start_time ? new Date(item.start_time) : null;
        const end = item.end_time ? new Date(item.end_time) : null;
        
        let dateStr = 'Unknown Date';
        let timeStr = '';
        let diffStr = 'N/A';

        // Check for valid dates and not the epoch
        if (start && end && start.getTime() > 0 && end.getTime() > 0) {
          dateStr = end.toLocaleDateString();
          timeStr = end.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
          const diffMs = end - start;
          const diffMins = Math.round(diffMs / 60000);
          diffStr = diffMins > 0 ? `${diffMins} mins` : '< 1 min';
        } else if (start && start.getTime() > 0) {
          dateStr = start.toLocaleDateString();
          timeStr = start.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
          diffStr = 'Unknown';
        }
        
        const tr = document.createElement('tr');
        
        const tdDateTime = document.createElement('td');
        tdDateTime.setAttribute('data-label', 'Date / Time');
        tdDateTime.textContent = dateStr + (timeStr ? ' ' + timeStr : '');
        tr.appendChild(tdDateTime);

        const tdBus = document.createElement('td');
        tdBus.setAttribute('data-label', 'Bus');
        tdBus.textContent = item.bus_id || '';
        tr.appendChild(tdBus);

        const tdDriver = document.createElement('td');
        tdDriver.setAttribute('data-label', 'Driver');
        tdDriver.textContent = item.driver_name || 'Unknown';
        tr.appendChild(tdDriver);

        const tdRoute = document.createElement('td');
        tdRoute.setAttribute('data-label', 'Route');
        tdRoute.textContent = item.route_name || 'Unknown';
        tr.appendChild(tdRoute);

        const tdDuration = document.createElement('td');
        tdDuration.setAttribute('data-label', 'Duration');
        tdDuration.textContent = diffStr;
        tr.appendChild(tdDuration);

        tableBody.appendChild(tr);
      });
    } else {
      tableBody.innerHTML = '<tr><td colspan="5" style="text-align: center; padding: 32px; color: var(--text-muted);">No trips recorded yet.</td></tr>';
    }
  } catch (err) {
    console.error('Analytics load error:', err);
    tableBody.innerHTML = '<tr><td colspan="5" style="text-align: center; padding: 32px; color: var(--red);">Error loading data.</td></tr>';
  }
}

async function clearAnalyticsData() {
  if (!confirm("Are you sure you want to clear all trip history? This cannot be undone.")) return;
  
  try {
    const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
    const res = await fetch(`${BACKEND_URL}/api/analytics/clear`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    if (!res.ok) throw new Error('Failed to clear analytics');
    loadAnalyticsData();
  } catch (err) {
    console.error('Clear analytics error:', err);
    alert('Error clearing analytics data: ' + err.message);
  }
}

// ============================================================================
// DESTINATION MANAGEMENT
// ============================================================================

/**
 * Load and display the current destination set by admin.
 * Auto-fills the form inputs for easy editing.
 */
async function loadDestination() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;

  const nameEl   = document.getElementById('dest-preview-name');
  const coordEl  = document.getElementById('dest-preview-coords');
  const byEl     = document.getElementById('dest-preview-by');
  const inpName  = document.getElementById('dest-inp-name');
  const inpLat   = document.getElementById('dest-inp-lat');
  const inpLon   = document.getElementById('dest-inp-lon');

  if (nameEl) nameEl.textContent = 'Loading...';

  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/destination`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to fetch destination');
    const data = await res.json();

    if (data.success && data.destination) {
      const d = data.destination;
      if (nameEl)  nameEl.textContent = d.name;
      if (coordEl) coordEl.textContent = `${parseFloat(d.latitude).toFixed(6)}° N, ${parseFloat(d.longitude).toFixed(6)}° E`;
      if (byEl) {
        const t = d.updated_at ? new Date(d.updated_at).toLocaleString() : '';
        byEl.textContent = d.updated_by ? `Last updated by ${d.updated_by}${t ? ' · ' + t : ''}` : '';
      }
      // Pre-fill form for quick editing
      if (inpName) inpName.value = d.name;
      if (inpLat)  inpLat.value  = d.latitude;
      if (inpLon)  inpLon.value  = d.longitude;
    } else {
      if (nameEl)  nameEl.textContent = 'No destination set yet';
      if (coordEl) coordEl.textContent = 'Enter a destination below to activate road-based ETA.';
    }
  } catch (err) {
    if (nameEl)  nameEl.textContent = 'Error loading destination';
    if (coordEl) coordEl.textContent = err.message;
    console.error('[loadDestination]', err);
  }
}

/**
 * Save the destination entered by admin.
 * Validates inputs, calls backend, refreshes preview.
 */
async function saveDestination() {
  const token    = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  const name     = (document.getElementById('dest-inp-name')?.value || '').trim();
  const latRaw   = document.getElementById('dest-inp-lat')?.value;
  const lonRaw   = document.getElementById('dest-inp-lon')?.value;
  const statusEl = document.getElementById('dest-save-status');
  const btn      = document.getElementById('btn-save-dest');

  if (!name)          { if (statusEl) statusEl.textContent = '⚠ Please enter a destination name.'; return; }
  if (!latRaw || !lonRaw) { if (statusEl) statusEl.textContent = '⚠ Please enter both latitude and longitude.'; return; }

  const lat = parseFloat(latRaw);
  const lon = parseFloat(lonRaw);
  if (isNaN(lat) || lat < -90  || lat > 90)  { if (statusEl) statusEl.textContent = '⚠ Invalid latitude (must be -90 to 90).';   return; }
  if (isNaN(lon) || lon < -180 || lon > 180) { if (statusEl) statusEl.textContent = '⚠ Invalid longitude (must be -180 to 180).'; return; }

  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Saving...'; }
  if (statusEl) statusEl.textContent = '';

  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/destination`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ name, latitude: lat, longitude: lon })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Save failed');

    if (statusEl) {
      statusEl.textContent = '✅ Destination saved! Students will use this immediately.';
      statusEl.style.color = '#059669';
      setTimeout(() => { if (statusEl) { statusEl.textContent = ''; statusEl.style.color = '#64748b'; } }, 4000);
    }

    // Refresh preview
    loadDestination();
    await logAdminAction(`Set destination to: ${name} (${lat.toFixed(4)}, ${lon.toFixed(4)})`);
  } catch (err) {
    if (statusEl) { statusEl.textContent = '❌ ' + err.message; statusEl.style.color = '#ef4444'; }
    console.error('[saveDestination]', err);
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-save"></i> Save Destination'; }
  }
}


// ============================================================================
// INSTITUTION PROFILE & ACCESS CODE MANAGEMENT
// ============================================================================
async function loadInstitutionData() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;

  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/access-code/status`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.success && data.institution) {
      const nameEl = document.getElementById('inst-info-name');
      const codeEl = document.getElementById('inst-info-code');
      const typeEl = document.getElementById('inst-info-type');
      const dateEl = document.getElementById('inst-info-date');
      const rotEl = document.getElementById('inst-code-rotated');
      const permEl = document.getElementById('inst-code-permission');
      const rotBtn = document.getElementById('btn-admin-rotate-code');

      if (nameEl) nameEl.textContent = data.institution.institution_name || 'Providence College of Engineering';
      if (codeEl) codeEl.textContent = data.institution.institution_code || 'PCE-001';
      if (typeEl) typeEl.textContent = data.institution.institution_type || 'college';
      if (dateEl) dateEl.textContent = data.institution.created_at ? new Date(data.institution.created_at).toLocaleDateString() : 'N/A';
      if (rotEl) rotEl.textContent = data.accessCode?.rotated_at ? new Date(data.accessCode.rotated_at).toLocaleDateString() : 'Initial Setup';
      if (permEl) {
        permEl.textContent = data.allow_admin_code_rotation ? 'Allowed' : 'Disabled by Platform Admin';
        permEl.style.color = data.allow_admin_code_rotation ? '#15803d' : '#ef4444';
      }
      if (rotBtn) {
        rotBtn.disabled = !data.allow_admin_code_rotation;
        if (!data.allow_admin_code_rotation) {
          rotBtn.style.opacity = '0.5';
          rotBtn.style.cursor = 'not-allowed';
          rotBtn.title = 'Rotation disabled by platform developer';
        } else {
          rotBtn.style.opacity = '1';
          rotBtn.style.cursor = 'pointer';
          rotBtn.title = '';
        }
      }
    }
    await Promise.all([loadInstitutionPinStatus(), loadInstitutionStaffCredentials()]);
  } catch (err) {
    console.warn('Could not load institution data:', err);
  }
}

async function loadInstitutionPinStatus() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/pin/status`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    const statusEl = document.getElementById('inst-pin-status');
    const updEl = document.getElementById('inst-pin-updated');
    if (statusEl) {
      statusEl.textContent = data.configured ? 'Configured (Active)' : 'Not Set';
      statusEl.style.color = data.configured ? '#15803d' : '#b45309';
    }
    if (updEl) {
      updEl.textContent = data.updated_at ? `${new Date(data.updated_at).toLocaleDateString()} (${data.updated_by || 'admin'})` : '-';
    }
  } catch (e) {
    console.warn('Could not load institutional PIN status:', e);
  }
}

async function adminSaveInstitutionPin() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  const inp = document.getElementById('inp-inst-new-pin');
  const pin = (inp?.value || '').trim();
  if (!/^\d{8,10}$/.test(pin)) {
    return alert('Institutional PIN must be 8 to 10 numeric digits.');
  }

  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ pin })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return alert(data.error || 'Failed to update Institutional PIN.');
    }
    if (inp) inp.value = '';
    await loadInstitutionPinStatus();
    alert('Institutional PIN updated successfully.');
  } catch (err) {
    alert('Network error updating Institutional PIN.');
  }
}

async function adminResetInstitutionPin() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  if (!confirm('Reset Institutional PIN to a newly generated random 8-digit PIN?')) return;

  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ reset: true })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return alert(data.error || 'Failed to reset Institutional PIN.');
    }
    await loadInstitutionPinStatus();
    alert(`NEW INSTITUTIONAL PIN GENERATED:\n\n${data.generatedPin}\n\nPlease record this 8-digit PIN securely now.`);
  } catch (err) {
    alert('Network error resetting Institutional PIN.');
  }
}

async function loadInstitutionStaffCredentials() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  try {
    const [adminsRes, driversRes] = await Promise.all([
      fetch(`${BACKEND_URL}/api/institution/admins`, { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch(`${BACKEND_URL}/api/institution/drivers`, { headers: { 'Authorization': `Bearer ${token}` } })
    ]);
    if (adminsRes.ok) {
      const aData = await adminsRes.json();
      const el = document.getElementById('inst-admins-list');
      if (el) {
        const names = (aData.admins || []).map(a => a.username);
        el.textContent = names.length ? `Active admins: ${names.join(', ')}` : 'No admins listed.';
      }
    }
    if (driversRes.ok) {
      const dData = await driversRes.json();
      const el = document.getElementById('inst-drivers-list');
      if (el) {
        const names = (dData.drivers || []).map(d => d.assigned_bus ? `${d.username} (${d.assigned_bus})` : d.username);
        el.textContent = names.length ? `Active drivers: ${names.join(', ')}` : 'No drivers listed.';
      }
    }
  } catch (e) {
    console.warn('Could not load staff credential lists:', e);
  }
}

async function adminSaveAdminCredential() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  const username = (document.getElementById('inp-staff-admin-user')?.value || '').trim();
  const password = document.getElementById('inp-staff-admin-pass')?.value || '';
  if (!username || password.length < 6) {
    return alert('Admin username and password/PIN (min 6 chars) are required.');
  }
  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/admins/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return alert(data.error || 'Failed to save admin credential.');
    }
    document.getElementById('inp-staff-admin-pass').value = '';
    await loadInstitutionStaffCredentials();
    alert(data.message || 'Admin credential updated.');
  } catch (err) {
    alert('Network error saving admin credential.');
  }
}

async function adminSaveDriverCredential() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;
  const username = (document.getElementById('inp-staff-driver-user')?.value || '').trim();
  const password = document.getElementById('inp-staff-driver-pass')?.value || '';
  const assigned_bus = (document.getElementById('inp-staff-driver-bus')?.value || '').trim();
  if (!username || password.length < 6) {
    return alert('Driver username and password/PIN (min 6 chars) are required.');
  }
  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/drivers/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ username, password, assigned_bus: assigned_bus || undefined })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return alert(data.error || 'Failed to save driver credential.');
    }
    document.getElementById('inp-staff-driver-pass').value = '';
    await loadInstitutionStaffCredentials();
    alert(data.message || 'Driver credential updated.');
  } catch (err) {
    alert('Network error saving driver credential.');
  }
}

async function adminRotateAccessCode() {
  const token = JSON.parse(sessionStorage.getItem('adminSession'))?.token;
  if (!token) return;

  if (!confirm('Are you sure you want to rotate your institution access code? The current access code will stop working immediately.')) {
    return;
  }

  const btn = document.getElementById('btn-admin-rotate-code');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Generating...';
  }

  try {
    const res = await fetch(`${BACKEND_URL}/api/institution/access-code/rotate`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();

    if (!res.ok || !data.success) {
      alert(data.error || 'Failed to rotate access code.');
    } else {
      await loadInstitutionData();
      alert(`NEW ACCESS CODE GENERATED:\n\n${data.accessCode}\n\nPlease copy this code and store it securely now. It will never be displayed again.`);
    }
  } catch (err) {
    alert('Error connecting to server.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fas fa-arrows-rotate"></i> Rotate Access Code';
    }
  }
}
