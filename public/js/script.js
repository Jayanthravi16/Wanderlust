(() => {
  'use strict'

  const forms = document.querySelectorAll('.needs-validation')

  const menuToggle = document.querySelector('.site-menu-toggle')
  const navbarMenu = document.querySelector('#site-navbar-menu')

  if (menuToggle && navbarMenu) {
    menuToggle.addEventListener('click', () => {
      const isExpanded = menuToggle.getAttribute('aria-expanded') === 'true'
      menuToggle.setAttribute('aria-expanded', String(!isExpanded))
      menuToggle.setAttribute('aria-label', isExpanded ? 'Open navigation menu' : 'Close navigation menu')
      navbarMenu.classList.toggle('is-open', !isExpanded)
    })
  }

  const deleteAccountOpen = document.querySelector('#delete-account-open')
  const deleteAccountDialog = document.querySelector('#delete-account-dialog')
  const deleteAccountCancel = document.querySelector('#delete-account-cancel')
  const deleteAccountPassword = document.querySelector('#delete-account-password')

  if (deleteAccountOpen && deleteAccountDialog && deleteAccountCancel && deleteAccountPassword) {
    deleteAccountOpen.addEventListener('click', () => {
      deleteAccountDialog.showModal()
      deleteAccountPassword.focus()
    })

    deleteAccountCancel.addEventListener('click', () => {
      deleteAccountDialog.close()
      deleteAccountOpen.focus()
    })

    deleteAccountDialog.addEventListener('close', () => {
      deleteAccountPassword.value = ''
    })
  }

  forms.forEach(form => {
    const controls = form.querySelectorAll('input, select, textarea')

    const updateInvalidState = control => {
      control.classList.toggle('is-invalid', !control.checkValidity())
    }

    form.addEventListener('submit', event => {
      if (!form.checkValidity()) {
        event.preventDefault()
        event.stopPropagation()
      }

      controls.forEach(updateInvalidState)
      form.classList.add('was-validated')
    })

    controls.forEach(control => {
      control.addEventListener('input', () => {
        if (form.classList.contains('was-validated')) {
          updateInvalidState(control)
        }
      })
      control.addEventListener('change', () => {
        if (form.classList.contains('was-validated')) {
          updateInvalidState(control)
        }
      })
    })
  })

  const ratingOptions = document.querySelectorAll('.review-rating-choice')

  if (ratingOptions.length > 0) {
    const updateRating = () => {
      const selectedRating = document.querySelector('input[name="review[rating]"]:checked')

      if (!selectedRating) return

      const rating = Number(selectedRating.value)

      ratingOptions.forEach((option, index) => {
        const optionRating = Number(option.querySelector('input').value)

        option.classList.toggle('is-selected', optionRating === rating)
        option.classList.toggle('is-lit', optionRating <= rating)
      })
    }

    document.querySelectorAll('input[name="review[rating]"]').forEach(input => {
      input.addEventListener('change', updateRating)
    })

    updateRating()
  }

  document.querySelectorAll('.flash-message-dismiss').forEach(button => {
    button.addEventListener('click', () => {
      const message = button.closest('.flash-message')

      if (!message) return

      message.classList.add('is-dismissing')
      message.addEventListener('transitionend', () => message.remove(), { once: true })
      window.setTimeout(() => message.remove(), 220)
    })
  })

  document.querySelectorAll('form.owner-delete-form').forEach(form => {
    form.addEventListener('submit', event => {
      const msg = form.dataset.confirmMessage || 'Delete this listing?'
      if (!window.confirm(msg)) {
        event.preventDefault()
      }
    })
  })

  const notifToggle = document.getElementById('owner-notifications-toggle')
  const notifPanel = document.getElementById('owner-notifications-panel')
  const notifBadge = document.getElementById('owner-notifications-badge')
  const markAllForm = document.getElementById('owner-notifications-mark-all-form')

  function setUnreadBadgeCount(count) {
    if (!notifBadge || !notifToggle) return
    const safeCount = Math.max(0, Number(count) || 0)
    if (safeCount === 0) {
      notifBadge.hidden = true
      notifBadge.textContent = '0'
    } else {
      notifBadge.hidden = false
      notifBadge.textContent = safeCount > 9 ? '9+' : String(safeCount)
    }
    notifToggle.setAttribute('aria-label', `Booking notifications (${safeCount} unread)`)
  }

  if (notifToggle && notifPanel) {
    notifToggle.addEventListener('click', event => {
      event.stopPropagation()
      const willOpen = notifPanel.hidden
      notifPanel.hidden = !willOpen
      notifToggle.setAttribute('aria-expanded', String(willOpen))
    })

    document.addEventListener('click', event => {
      if (!notifPanel.hidden && !event.target.closest('.site-notifications-menu')) {
        notifPanel.hidden = true
        notifToggle.setAttribute('aria-expanded', 'false')
      }
    })

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !notifPanel.hidden) {
        notifPanel.hidden = true
        notifToggle.setAttribute('aria-expanded', 'false')
        notifToggle.focus()
      }
    })

    notifPanel.querySelectorAll('.site-notification-item').forEach(item => {
      item.addEventListener('click', () => {
        const notifId = item.dataset.notificationId
        if (notifId && item.dataset.unread === 'true') {
          item.dataset.unread = 'false'
          item.classList.remove('is-unread')
          const dot = item.querySelector('.site-notification-dot')
          if (dot) dot.remove()
          const remaining = notifPanel.querySelectorAll('.site-notification-item[data-unread="true"]').length
          setUnreadBadgeCount(remaining)
          fetch(`/owner/notifications/${notifId}/read`, {
            method: 'POST',
            headers: { Accept: 'application/json' },
            keepalive: true,
          }).catch(() => {})
        }
        notifPanel.hidden = true
        notifToggle.setAttribute('aria-expanded', 'false')
      })
    })
  }

  if (markAllForm && notifPanel) {
    markAllForm.addEventListener('submit', async event => {
      event.preventDefault()
      try {
        const res = await fetch('/owner/notifications/read-all', {
          method: 'POST',
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) return
        notifPanel.querySelectorAll('.site-notification-item').forEach(item => {
          item.dataset.unread = 'false'
          item.classList.remove('is-unread')
          const dot = item.querySelector('.site-notification-dot')
          if (dot) dot.remove()
        })
        setUnreadBadgeCount(0)
        markAllForm.remove()
      } catch {
        markAllForm.submit()
      }
    })
  }
})()