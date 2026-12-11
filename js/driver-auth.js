async function handleDriverLogin(username, password, institution_id = null, institution_token = null) {
  try {
    // Authenticate Driver via secure backend API (scoped to institution)
    const driverRes = await fetch(`${BACKEND_URL}/api/auth/login-driver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, institution_id, institution_token })
    });
    
    let driverData;
    const textRes = await driverRes.text();
    try {
      driverData = JSON.parse(textRes);
    } catch (e) {
      if (!driverRes.ok) {
        throw new Error(textRes || 'Login failed with status ' + driverRes.status);
      } else {
        throw new Error('Invalid response from server');
      }
    }
    
    if (!driverRes.ok) throw new Error(driverData.error || 'Invalid username or password');

    const session = {
      role: 'driver',
      driverId: driverData.driver.id, // Use actual UUID, not username
      assignedBus: driverData.driver.assignedBus,
      username: driverData.driver.username,
      institution_id: driverData.institution_id || institution_id || null,
      institutionName: driverData.institution_name || null,
      institutionCode: driverData.institution_code || null,
      token: driverData.token
    };

    localStorage.setItem('driverSession', JSON.stringify(session));

    // The backend now automatically handles registering the driver session in realtime
    // via the /api/auth/login-driver endpoint.

    window.location.replace('driver-dashboard.html');
    
  } catch (err) {
    throw new Error('Login failed: ' + err.message);
  }
}

async function driverLogout() {
  const session = JSON.parse(localStorage.getItem('driverSession') || '{}');
  if (session && session.token) {
    try {
      await fetch(`${BACKEND_URL}/api/auth/logout-driver`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.token}` }
      });
    } catch(e) {
      console.warn("Logout ping failed", e);
    }
  }
  localStorage.removeItem('driverSession');
  localStorage.removeItem('activeTripId');
  localStorage.removeItem('activeBusId');
  localStorage.removeItem('activeTripType');
  sessionStorage.clear();
  window.location.replace('driver-login.html');
}
