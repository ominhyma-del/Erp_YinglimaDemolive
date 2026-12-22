"""
Mobile App support module (Flutter client).

Additive only: the mobile app uses every existing REST endpoint exactly like
the web app.  This module adds just what a phone needs on top of that:

* ``GET  /mobile/bootstrap``      -- profile + permissions + branding + app-version policy in ONE call
* ``POST /mobile/devices``        -- register / refresh this phone (install id, push token, app version)
* ``GET  /mobile/devices``        -- the caller's own registered phones
* ``DELETE /mobile/devices/{id}`` -- sign one of the caller's phones out (revokes that login session here)

Push notifications (Firebase Cloud Messaging HTTP v1) are sent for every
``notifications`` row committed to the database -- see :mod:`app.mobile.push`.
Push is OFF unless ``MOBILE_PUSH_ENABLED=true`` and a service account is configured.
"""
