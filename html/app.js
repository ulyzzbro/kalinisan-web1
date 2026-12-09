(() => {
    const api = '../api.php';
    const page = location.pathname.split('/').pop();
    const adminPage = page.startsWith('admin-');
    const publicPage = ['login.html', 'register.html'].includes(page);
    let announcementLoadId = 0;
    let reloadAdminUsers = null;
    let leafletLoadPromise = null;
    let addressLookupQueue = Promise.resolve();
    let lastAddressLookupAt = 0;
    let preferenceSaveQueue = Promise.resolve();
    let preferenceSaveSequence = 0;

    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
    const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const dateTime = (value) => value ? new Date(String(value).replace(' ', 'T')).toLocaleString() : '';
    const dateOnly = (value) => value ? new Date(String(value).replace(' ', 'T')).toLocaleDateString() : '';
    const statusClass = (status) => status === 'Resolved' ? 'resolved' : status === 'Pending' ? 'pending' : 'reviewing';

    function applyDisplaySettings(theme, textSize) {
        document.body.dataset.theme = theme === 'dark' ? 'dark' : 'light';
        document.body.dataset.textSize = textSize === 'large' ? 'large' : 'normal';
    }

    function animateContentArrival(container) {
        container.classList.remove('content-arriving');
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        requestAnimationFrame(() => {
            if (container.isConnected) container.classList.add('content-arriving');
        });
    }

    function loadLeaflet() {
        if (window.L) return Promise.resolve();
        if (leafletLoadPromise) return leafletLoadPromise;

        const existingStylesheet = document.querySelector('link[href*="leaflet.css"]');
        const stylesheetPromise = existingStylesheet
            ? Promise.resolve()
            : new Promise((resolve, reject) => {
                const stylesheet = document.createElement('link');
                stylesheet.rel = 'stylesheet';
                stylesheet.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
                stylesheet.onload = resolve;
                stylesheet.onerror = () => {
                    stylesheet.remove();
                    reject(new Error('The map styles did not load. Check your internet connection and try again.'));
                };
                document.head.appendChild(stylesheet);
            });
        leafletLoadPromise = stylesheetPromise.then(() => new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('The map library did not load. Check your internet connection and try again.'));
            document.head.appendChild(script);
        })).catch((error) => {
            leafletLoadPromise = null;
            throw error;
        });
        return leafletLoadPromise;
    }

    function initializeAddressPickers() {
        document.querySelectorAll('.address-picker').forEach((picker) => {
            const input = picker.querySelector('input');
            const toggle = picker.querySelector('.address-picker-toggle');
            const panel = picker.querySelector('.address-picker-panel');
            const mapElement = picker.querySelector('.address-picker-map');
            const status = picker.querySelector('.address-picker-status');
            if (!input || !toggle || !panel || !mapElement || !status) return;

            let map = null;
            let marker = null;
            let acceptedPosition = null;
            let lookupId = 0;

            toggle.addEventListener('click', async () => {
                panel.hidden = !panel.hidden;
                const isOpen = !panel.hidden;
                toggle.setAttribute('aria-expanded', String(isOpen));
                toggle.textContent = isOpen ? 'Close map' : 'Pick on map';
                if (!isOpen) return;

                try {
                    await loadLeaflet();
                    if (!map) {
                        map = window.L.map(mapElement).setView([14.2866761, 122.6794656], 16);
                        window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                            maxZoom: 19,
                            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
                        }).addTo(map);
                        map.on('click', (event) => selectAddressPoint(event.latlng));
                    }
                    window.requestAnimationFrame(() => map.invalidateSize());
                } catch (error) {
                    status.textContent = error.message || 'The map could not be loaded.';
                    status.classList.add('is-error');
                }
            });

            function rejectAddress(message) {
                if (marker && acceptedPosition) {
                    marker.setLatLng(acceptedPosition);
                } else if (marker) {
                    map.removeLayer(marker);
                    marker = null;
                }
                status.textContent = message;
                status.classList.add('is-error');
            }

            async function reverseGeocode(position, zoom, thisLookup) {
                const wait = Math.max(0, 1100 - (Date.now() - lastAddressLookupAt));
                if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait));
                if (thisLookup !== lookupId) return null;

                lastAddressLookupAt = Date.now();
                const url = new URL('https://nominatim.openstreetmap.org/reverse');
                url.search = new URLSearchParams({
                    format: 'jsonv2',
                    lat: position.lat,
                    lon: position.lng,
                    zoom,
                    addressdetails: 1
                });
                const response = await fetch(url, { headers: { Accept: 'application/json' } });
                if (!response.ok) throw new Error('OpenStreetMap could not check this point. Try again later.');
                return response.json();
            }

            async function selectAddressPoint(position) {
                const thisLookup = ++lookupId;
                status.classList.remove('is-error');
                status.textContent = 'Checking this point is in Barangay Calero...';
                if (!marker) {
                    marker = window.L.marker(position, { draggable: true }).addTo(map);
                    marker.on('dragend', () => selectAddressPoint(marker.getLatLng()));
                } else {
                    marker.setLatLng(position);
                }

                try {
                    const lookup = addressLookupQueue.then(async () => {
                        const detailedResult = await reverseGeocode(position, 18, thisLookup);
                        if (!detailedResult || thisLookup !== lookupId) return null;
                        const municipalityResult = await reverseGeocode(position, 12, thisLookup);
                        if (!municipalityResult || thisLookup !== lookupId) return null;
                        return { detailedResult, municipalityResult };
                    });
                    addressLookupQueue = lookup.catch(() => {});
                    const results = await lookup;
                    if (thisLookup !== lookupId) return;
                    if (!results) return;

                    const { detailedResult, municipalityResult } = results;
                    const detailedAddress = [
                        detailedResult.display_name,
                        ...Object.values(detailedResult.address || {})
                    ].filter(Boolean).join(', ');
                    const municipalityAddress = [
                        municipalityResult.display_name,
                        ...Object.values(municipalityResult.address || {})
                    ].filter(Boolean).join(', ');
                    if (!/\bCalero\b/i.test(detailedAddress) || !/\bJose Panganiban\b/i.test(municipalityAddress)) {
                        rejectAddress('Choose a point identified as Barangay Calero, Jose Panganiban.');
                        return;
                    }
                    if (!detailedResult.display_name) {
                        rejectAddress('No address was found for this point. Choose another location in Calero.');
                        return;
                    }

                    const municipalityDetails = municipalityResult.address || {};
                    const municipality = municipalityDetails.town ||
                        municipalityDetails.city ||
                        municipalityDetails.municipality ||
                        'Jose Panganiban';
                    input.value = `${detailedResult.display_name} (${municipality})`;
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    acceptedPosition = window.L.latLng(position.lat, position.lng);
                    status.textContent = 'Address selected in Barangay Calero. You can close the map or choose another point.';
                } catch (error) {
                    if (thisLookup !== lookupId) return;
                    rejectAddress(error.message || 'The address could not be checked. Try again.');
                }
            }
        });
    }

    function updateReportSteps() {
        const locationReady = Boolean(document.getElementById('location') && document.getElementById('location').value);
        const descriptionReady = Boolean(document.getElementById('description') && document.getElementById('description').value.trim());
        const photos = document.getElementById('photos');
        const analysisToken = document.getElementById('analysis-token');
        const photosSelected = Boolean(photos && photos.files.length);
        const photoAnalysisReady = !photosSelected || Boolean(analysisToken && analysisToken.value);
        const locationStep = document.getElementById('report-step-location');
        const detailsStep = document.getElementById('report-step-details');
        const photosStep = document.getElementById('report-step-photos');
        if (!locationStep || !detailsStep || !photosStep) return;

        locationStep.classList.toggle('is-complete', locationReady);
        detailsStep.classList.toggle('is-complete', locationReady && descriptionReady);
        photosStep.classList.toggle('is-complete', photosSelected && photoAnalysisReady);
        locationStep.classList.remove('is-current');
        detailsStep.classList.remove('is-current');
        photosStep.classList.remove('is-current');
        if (!locationReady) {
            locationStep.classList.add('is-current');
        } else if (!descriptionReady) {
            detailsStep.classList.add('is-current');
        } else if (photosSelected && !photoAnalysisReady) {
            photosStep.classList.add('is-current');
        }
        const progressStatus = document.getElementById('report-progress-status');
        if (progressStatus) {
            progressStatus.textContent = !locationReady
                ? 'Place a pin to get started'
                : !descriptionReady
                    ? 'Add a short description'
                    : !photoAnalysisReady
                        ? 'Waiting for photo analysis'
                        : 'Ready to submit';
        }
    }

    function renderReportImages(report, detail = false) {
        if (!Array.isArray(report.images) || !report.images.length) return '';
        const images = report.images.map((image) => {
            const src = `${api}?action=report-image&id=${encodeURIComponent(image.id)}`;
            return `<img src="${src}" alt="Photo attached to ${escapeHtml(report.category)}" loading="lazy">`;
        }).join('');
        return `<div class="report-images${detail ? ' detail-images' : ''}" aria-label="Uploaded report photos">${images}</div>`;
    }

    function announcementImageUrl(image) {
        return `${api}?action=announcement-image&id=${encodeURIComponent(image.id)}`;
    }

    function renderAnnouncementThumbnail(announcement, className, icon) {
        const image = Array.isArray(announcement.images) ? announcement.images[0] : null;
        const content = image
            ? `<img src="${announcementImageUrl(image)}" alt="" loading="lazy">`
            : `<i data-lucide="${icon}"></i>`;
        return `<span class="${className}">${content}</span>`;
    }

    function renderAnnouncementPhotoGallery(announcement, className = '') {
        if (!Array.isArray(announcement.images) || !announcement.images.length) return '';
        const title = escapeHtml(announcement.title);
        const images = announcement.images.map((image, index) =>
            `<img src="${announcementImageUrl(image)}" alt="Photo ${index + 1} for ${title}" loading="lazy">`
        ).join('');
        return `<div class="announcement-photo-gallery${className ? ` ${className}` : ''}" role="group" aria-label="Photos for ${title}">${images}</div>`;
    }

    function initializeAnnouncementPhotoUpload(form, existingCount = 0) {
        const input = form.querySelector('#announcement-photos');
        const previews = form.querySelector('#announcement-photo-previews');
        const errorMessage = form.querySelector('#announcement-photo-error');
        const helpText = form.querySelector('#announcement-photo-help');
        const previewGallery = document.getElementById('announcement-preview-photos');
        const uploadContainer = form.querySelector('.admin-photo-upload');
        if (!input || !previews || !errorMessage || !helpText || !uploadContainer) return;

        const availableSlots = Math.max(0, 5 - existingCount);
        const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
        let previewUrls = [];

        function clearPreviewUrls() {
            previewUrls.forEach((url) => URL.revokeObjectURL(url));
            previewUrls = [];
        }

        function renderPreviews() {
            clearPreviewUrls();
            previews.replaceChildren();
            if (previewGallery) previewGallery.replaceChildren();
            const files = Array.from(input.files || []);
            previews.hidden = files.length === 0;
            if (previewGallery) previewGallery.hidden = files.length === 0;

            files.forEach((file, index) => {
                const url = URL.createObjectURL(file);
                previewUrls.push(url);

                const item = document.createElement('div');
                item.className = 'admin-selected-photo';
                const image = document.createElement('img');
                image.src = url;
                image.alt = file.name || `Selected photo ${index + 1}`;
                const removeButton = document.createElement('button');
                removeButton.type = 'button';
                removeButton.className = 'admin-selected-photo-remove';
                removeButton.setAttribute('aria-label', `Remove ${file.name || `photo ${index + 1}`}`);
                removeButton.innerHTML = '<i data-lucide="x"></i>';
                removeButton.addEventListener('click', () => {
                    const transfer = new DataTransfer();
                    Array.from(input.files || []).forEach((selectedFile, fileIndex) => {
                        if (fileIndex !== index) transfer.items.add(selectedFile);
                    });
                    input.files = transfer.files;
                    renderPreviews();
                    if (window.lucide) window.lucide.createIcons();
                });
                const fileName = document.createElement('small');
                fileName.textContent = file.name;
                item.append(image, removeButton, fileName);
                previews.append(item);

                if (previewGallery) {
                    const previewImage = document.createElement('img');
                    previewImage.src = url;
                    previewImage.alt = file.name || `Selected photo ${index + 1}`;
                    previewGallery.append(previewImage);
                }
            });
        }

        function showError(message) {
            errorMessage.textContent = message;
            errorMessage.hidden = false;
        }

        function clearError() {
            errorMessage.textContent = '';
            errorMessage.hidden = true;
        }

        if (availableSlots === 0) {
            input.disabled = true;
            uploadContainer.classList.add('is-full');
            helpText.textContent = 'This post already has the maximum of 5 photos.';
        } else if (existingCount > 0) {
            helpText.textContent = `You can add ${availableSlots} more ${availableSlots === 1 ? 'photo' : 'photos'} (5 photos maximum).`;
        }

        input.addEventListener('change', () => {
            const files = Array.from(input.files || []);
            const invalidFile = files.find((file) =>
                !allowedMimeTypes.includes(file.type) || file.size < 1 || file.size > 5 * 1024 * 1024
            );
            if (files.length > availableSlots) {
                showError(`You can attach up to ${availableSlots} more ${availableSlots === 1 ? 'photo' : 'photos'} to this post.`);
                input.value = '';
                renderPreviews();
                return;
            }
            if (invalidFile) {
                showError('Photos must be valid JPEG, PNG, or WebP images no larger than 5 MB each.');
                input.value = '';
                renderPreviews();
                return;
            }
            clearError();
            renderPreviews();
            if (window.lucide) window.lucide.createIcons();
        });
    }

    async function get(action, params = {}, allowUnauthenticated = false) {
        const query = new URLSearchParams({ action, ...params });
        const response = await fetch(`${api}?${query}`, { credentials: 'same-origin' });
        const result = await response.json();
        if (response.status === 401 && allowUnauthenticated) return null;
        if (response.status === 401 && !publicPage) {
            location.href = 'login.html';
            throw new Error('redirecting');
        }
        if (!response.ok) throw new Error(result.error || 'Unable to load data.');
        return result;
    }

    function showError(error) {
        window.alert(error.message || 'The request could not be completed.');
    }

    function renderReports(container, reports, admin) {
        if (!container) return;
        const reportCount = document.getElementById(admin ? 'admin-report-count' : 'my-reports-count');
        if (reportCount) {
            reportCount.textContent = `${reports.length} ${reports.length === 1 ? 'report' : 'reports'}`;
        }
        if (!reports.length) {
            container.innerHTML = page === 'my-reports.html'
                ? `<div class="feed-empty-state">
                    <span class="feed-empty-icon"><i data-lucide="clipboard-list"></i></span>
                    <h3>No reports to show</h3>
                    <p>Your submitted reports will appear here. Start by telling us about a cleanliness issue in your community.</p>
                    <a href="submit-report.html" class="btn fill">Submit a report</a>
                </div>`
                : '<p class="empty">No reports have been submitted yet.</p>';
            if (window.lucide && page === 'my-reports.html') window.lucide.createIcons();
            return;
        }
        container.innerHTML = reports.map((report) => {
            const details = `${escapeHtml(report.location)} &middot; ${escapeHtml(dateOnly(report.created_at))}`;
            const item = `<div><h4>${escapeHtml(report.category)}</h4><p>${details}${admin ? ` &middot; ${escapeHtml(report.full_name)}` : ''}</p>${renderReportImages(report)}</div>
                <div class="row"><span class="status ${statusClass(report.status)}">${escapeHtml(report.status)}</span></div>`;
            if (admin) {
                return `<a href="admin-report-detail.html?id=${encodeURIComponent(report.id)}" class="report-item admin-report-item">${item}</a>`;
            }
            const deleteForm = report.status === 'Pending'
                ? page === 'my-reports.html'
                    ? `<form class="resident-report-actions" action="${api}?action=delete-report" method="post"><input type="hidden" name="id" value="${escapeHtml(report.id)}"><button class="btn danger" type="submit"><i data-lucide="trash-2"></i> Delete</button></form>`
                    : `<form action="${api}?action=delete-report" method="post"><input type="hidden" name="id" value="${escapeHtml(report.id)}"><button class="btn danger" type="submit">Delete</button></form>`
                : '';
            if (page === 'my-reports.html') {
                return `<article class="resident-report-card">
                    <a href="report-detail.html?id=${encodeURIComponent(report.id)}" class="resident-report-link" aria-label="View ${escapeHtml(report.category)} report">
                        <div class="resident-report-top">
                            <span class="resident-report-icon"><i data-lucide="clipboard-list"></i></span>
                            <span class="status ${statusClass(report.status)}">${escapeHtml(report.status)}</span>
                        </div>
                        <h3>${escapeHtml(report.category)}</h3>
                        <p class="resident-report-location"><i data-lucide="map-pin"></i><span>${escapeHtml(report.location)}</span></p>
                        <p class="resident-report-date"><i data-lucide="calendar-days"></i>Submitted ${escapeHtml(dateOnly(report.created_at))}</p>
                        <p class="resident-report-description">${escapeHtml(report.description)}</p>
                        ${renderReportImages(report)}
                        <span class="resident-report-view">View report details <i data-lucide="arrow-right"></i></span>
                    </a>
                    ${deleteForm}
                </article>`;
            }
            return `<div class="report-item">${item}${deleteForm}</div>`;
        }).join('');
        if (window.lucide && page === 'my-reports.html') window.lucide.createIcons();
    }

    function reportListTarget() {
        if (page === 'index.html') return document.querySelector('.dashboard-content > .content-card');
        if (page === 'my-reports.html') return document.getElementById('report-list');
        if (page === 'admin-reports.html') return document.getElementById('admin-report-list');
        return document.querySelector('.main-content > .content-card:last-of-type');
    }

    async function loadDashboard() {
        const data = await get('dashboard');
        const stats = document.querySelectorAll('.dashboard-stats .stat-card h2');
        if (adminPage) {
            [data.counts.Pending, data.counts['Under Review'], data.counts.Resolved, data.total, data.resident_count, data.activity_count].forEach((value, index) => {
                if (stats[index]) stats[index].textContent = value;
            });
            const pendingCount = document.getElementById('quick-pending-count');
            if (pendingCount) pendingCount.textContent = data.counts.Pending;
        } else {
            [data.total, data.counts.Pending, data.counts.Resolved].forEach((value, index) => {
                if (stats[index]) stats[index].textContent = value;
            });
            if (stats[3]) stats[3].textContent = data.activity_count;
        }
        const reports = adminPage
            ? document.getElementById('admin-dashboard-reports')
            : document.querySelector('.dashboard-content > .content-card');
        if (reports) {
            reports.querySelectorAll('.report-item').forEach((item) => item.remove());
            reports.querySelectorAll('.empty').forEach((item) => item.remove());
            const holder = document.createElement('div');
            renderReports(holder, data.reports.slice(0, adminPage ? 5 : 3), adminPage);
            reports.append(...holder.childNodes);
        }
        if (adminPage) {
            const collections = document.getElementById('admin-upcoming-collections');
            if (collections) {
                collections.querySelectorAll('.admin-agenda-item, .empty').forEach((item) => item.remove());
                if (data.schedules.length) {
                    collections.insertAdjacentHTML('beforeend', data.schedules.map((schedule) =>
                        `<a href="admin-schedule.html" class="admin-agenda-item">
                            <span class="admin-agenda-icon"><i data-lucide="trash-2"></i></span>
                            <span><strong>${escapeHtml(schedule.waste_type)}</strong><small>${escapeHtml(schedule.location)} &middot; ${escapeHtml(dateTime(schedule.collection_at))}</small></span>
                        </a>`
                    ).join(''));
                } else {
                    collections.insertAdjacentHTML('beforeend', '<p class="empty">No upcoming collections are scheduled.</p>');
                }
                animateContentArrival(collections);
            }
            const activities = document.getElementById('admin-upcoming-activities');
            if (activities) {
                activities.querySelectorAll('.admin-agenda-item, .empty').forEach((item) => item.remove());
                if (data.activities.length) {
                    activities.insertAdjacentHTML('beforeend', data.activities.map((activity) =>
                        `<a href="admin-announcement-detail.html?id=${encodeURIComponent(activity.id)}" class="admin-agenda-item">
                            <span class="admin-agenda-icon activity"><i data-lucide="sprout"></i></span>
                            <span><strong>${escapeHtml(activity.title)}</strong><small>${escapeHtml(activity.location || 'Location not set')} &middot; ${escapeHtml(dateTime(activity.event_at))}</small></span>
                        </a>`
                    ).join(''));
                } else {
                    activities.insertAdjacentHTML('beforeend', '<p class="empty">No upcoming clean-up activities are scheduled.</p>');
                }
                animateContentArrival(activities);
            }
        }
        const updates = document.querySelector('.dashboard-content > .content-card:nth-child(2)');
        if (updates && !adminPage) {
            updates.querySelectorAll('.update-item').forEach((item) => item.remove());
            updates.querySelectorAll('.empty').forEach((item) => item.remove());
            const items = adminPage
                ? data.schedules.map((schedule) => ({
                    icon: 'trash-2',
                    title: schedule.waste_type,
                    description: `${schedule.location} · ${dateTime(schedule.collection_at)}`
                }))
                : data.announcements.map((announcement) => ({
                    icon: 'megaphone',
                    title: announcement.title,
                    description: announcement.description
                }));
            items.slice(0, 3).forEach((entry) => {
                const item = document.createElement('div');
                item.className = 'update-item';
                item.innerHTML = `<i data-lucide="${entry.icon}"></i><div><h4>${escapeHtml(entry.title)}</h4><p>${escapeHtml(entry.description)}</p></div>`;
                updates.append(item);
            });
            if (!items.length) updates.insertAdjacentHTML('beforeend', '<p class="empty">No items to show.</p>');
        }
        if (window.lucide) window.lucide.createIcons();
    }

    async function loadReports(admin) {
        const params = new URLSearchParams(location.search);
        const selectedStatus = params.get('status') || '';
        const searchInput = document.querySelector('.admin-report-search input[name="q"]');
        if (searchInput) searchInput.value = params.get('q') || '';
        document.querySelectorAll('.main-content .tabs a').forEach((tab) => {
            const tabStatus = new URL(tab.href).searchParams.get('status') || '';
            tab.classList.toggle('on', tabStatus === selectedStatus);
        });
        const data = await get('reports', {
            status: selectedStatus,
            q: params.get('q') || ''
        });
        renderReports(reportListTarget(), data.reports, admin);
    }

    function updateAnnouncementPagination(data) {
        const pagination = document.getElementById('announcement-pagination');
        if (!pagination) return;
        const total = Number(data.total) || 0;
        const perPage = Number(data.per_page) || 8;
        const pageNumber = Number(data.page) || 1;
        const totalPages = Number(data.total_pages) || 1;
        pagination.hidden = totalPages <= 1;
        const start = total ? (pageNumber - 1) * perPage + 1 : 0;
        const end = Math.min(pageNumber * perPage, total);
        const summary = document.getElementById('announcement-pagination-summary');
        const pageLabel = document.getElementById('announcement-page-label');
        const previousButton = document.getElementById('announcement-page-previous');
        const nextButton = document.getElementById('announcement-page-next');
        if (summary) summary.textContent = `Showing ${start}-${end} of ${total} items`;
        if (pageLabel) pageLabel.textContent = `Page ${pageNumber} of ${totalPages}`;
        if (previousButton) {
            previousButton.disabled = pageNumber <= 1;
            previousButton.dataset.announcementPage = String(Math.max(1, pageNumber - 1));
        }
        if (nextButton) {
            nextButton.disabled = pageNumber >= totalPages;
            nextButton.dataset.announcementPage = String(Math.min(totalPages, pageNumber + 1));
        }
    }

    async function loadAnnouncements(admin) {
        const thisLoad = ++announcementLoadId;
        const params = new URLSearchParams(location.search);
        const archivedView = params.get('archived') === '1';
        const typeFilter = params.get('type') || '';
        const search = params.get('q') || '';
        document.querySelectorAll('.announcement-status-tabs a').forEach((tab) => {
            const tabArchived = new URL(tab.href).searchParams.get('archived') === '1';
            tab.classList.toggle('on', tabArchived === archivedView);
        });
        document.querySelectorAll('.announcement-type-tabs a').forEach((tab) => {
            const tabType = new URL(tab.href).searchParams.get('type') || '';
            tab.classList.toggle('on', tabType === typeFilter);
        });
        const data = await get('announcements', {
            archived: archivedView ? '1' : '',
            type: admin ? typeFilter : '',
            page: params.get('page') || '1',
            q: search
        });
        if (thisLoad !== announcementLoadId) return;
        const requestedPage = Number(params.get('page')) || 1;
        if (Number(data.page) !== requestedPage) {
            const correctedUrl = new URL(location.href);
            if (Number(data.page) > 1) correctedUrl.searchParams.set('page', String(data.page));
            else correctedUrl.searchParams.delete('page');
            history.replaceState(null, '', correctedUrl);
        }
        const announcementCount = document.getElementById('announcement-count');
        if (announcementCount) {
            const count = Number(data.unread_count) || 0;
            announcementCount.dataset.unreadCount = String(count);
            announcementCount.textContent = `${count} unread`;
        }
        const adminAnnouncementCount = document.getElementById('admin-announcement-count');
        if (adminAnnouncementCount) {
            adminAnnouncementCount.textContent = `${data.total} ${Number(data.total) === 1 ? 'item' : 'items'}`;
        }
        const searchInput = document.getElementById('announcement-search');
        if (searchInput) {
            searchInput.value = search;
            const clearButton = document.getElementById('clear-announcement-search');
            if (clearButton) clearButton.hidden = !search;
        }
        updateAnnouncementPagination(data);
        const container = document.getElementById('announcement-list') ||
            document.querySelector('.main-content .grid') ||
            document.querySelector('.section-title + .tabs + .content-card');
        if (!container) return;
        if (!data.announcements.length) {
            if (admin && search) {
                container.innerHTML = '<p class="empty">No announcements or events match this search and the selected filters.</p>';
            } else if (admin && archivedView) {
                container.innerHTML = '<p class="empty">No archived announcements or events match this filter.</p>';
            } else if (admin && typeFilter === 'cleanup') {
                container.innerHTML = '<p class="empty">No clean-up events have been posted yet.</p>';
            } else if (admin && typeFilter === 'general') {
                container.innerHTML = '<p class="empty">No announcements have been posted yet.</p>';
            } else if (!admin) {
                container.innerHTML = `<div class="feed-empty-state">
                    <span class="feed-empty-icon"><i data-lucide="megaphone"></i></span>
                    <h3>No announcements yet</h3>
                    <p>There are no community updates right now. Check back later for news and activities.</p>
                </div>`;
            } else {
                container.innerHTML = '<p class="empty">No announcements have been posted yet.</p>';
            }
            animateContentArrival(container);
            if (window.lucide) window.lucide.createIcons();
            return;
        }
        container.innerHTML = data.announcements.map((item) => {
            if (admin) {
                const archived = Number(item.is_archived) === 1;
                const archiveAction = archived ? 'unarchive-announcement' : 'archive-announcement';
                const archiveLabel = archived ? 'Unarchive' : 'Archive';
                const isCleanup = item.type === 'cleanup';
                const typeLabel = isCleanup ? 'Clean-up event' : 'Announcement';
                const eventDetails = isCleanup
                    ? `<p>${escapeHtml(dateTime(item.event_at))}${item.location ? ` &middot; ${escapeHtml(item.location)}` : ''}</p>`
                    : '';
                return `<div class="report-item announcement-item">
                    <a href="admin-announcement-detail.html?id=${encodeURIComponent(item.id)}" class="announcement-card-link">
                        ${renderAnnouncementThumbnail(item, 'admin-announcement-thumbnail', isCleanup ? 'sprout' : 'megaphone')}
                        <div class="admin-announcement-copy">
                            <span class="announcement-type ${isCleanup ? 'event' : 'general'}">${typeLabel}</span>
                            <h4>${escapeHtml(item.title)}</h4>
                            <p>${escapeHtml(item.description)}</p>
                            ${eventDetails}
                        </div>
                    </a>
                    <div class="row announcement-item-actions">
                        <form action="${api}?action=${archiveAction}" method="post"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="btn" type="submit">${archiveLabel}</button></form>
                        <form action="${api}?action=delete-announcement" method="post"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="btn danger" type="submit">Delete</button></form>
                    </div>
                </div>`;
            }
            const isCleanup = item.type === 'cleanup';
            const isRead = Number(item.is_read) === 1;
            const typeLabel = isCleanup ? 'Clean-up activity' : 'Community announcement';
            const eventDetails = isCleanup
                ? `<div class="community-event-details">
                    <p><i data-lucide="calendar-days"></i><span>${escapeHtml(dateTime(item.event_at))}</span></p>
                    <p><i data-lucide="map-pin"></i><span>${escapeHtml(item.location || 'Location to be announced')}</span></p>
                    <p><i data-lucide="users"></i><span>${escapeHtml(item.participant_count)} joined</span></p>
                </div>`
                : '';
            return `<details class="community-announcement-card${isCleanup ? ' is-event' : ''}${isRead ? '' : ' is-unread'}" data-item-id="${escapeHtml(item.id)}" data-read="${isRead ? '1' : '0'}">
                <summary class="community-announcement-summary">
                    ${renderAnnouncementThumbnail(item, 'community-announcement-thumbnail', isCleanup ? 'sprout' : 'megaphone')}
                    <span class="community-announcement-summary-copy">
                        <span class="community-announcement-labels">
                            <span class="announcement-type ${isCleanup ? 'event' : 'general'}">${typeLabel}</span>
                            ${isRead ? '' : '<span class="unread-indicator">Unread</span>'}
                        </span>
                        <span class="community-announcement-summary-title">${escapeHtml(item.title)}</span>
                        <span class="community-announcement-summary-date">${escapeHtml(dateTime(item.created_at))}</span>
                    </span>
                    <span class="community-announcement-chevron"><i data-lucide="chevron-down"></i></span>
                </summary>
                <div class="community-announcement-details">
                    <p class="community-announcement-description">${escapeHtml(item.description)}</p>
                    ${renderAnnouncementPhotoGallery(item, 'community-announcement-photos')}
                    ${eventDetails}
                    <div class="community-announcement-footer">
                        <span><i data-lucide="user-round"></i> ${escapeHtml(item.author)}</span>
                        ${isCleanup ? '<a href="cleanup-activities.html">View activity <i data-lucide="arrow-right"></i></a>' : `<span><i data-lucide="clock-3"></i> Posted ${escapeHtml(dateTime(item.created_at))}</span>`}
                    </div>
                </div>
            </details>`;
        }).join('');
        animateContentArrival(container);
        if (window.lucide) window.lucide.createIcons();
    }

    async function loadAnnouncementDetail() {
        const id = new URLSearchParams(location.search).get('id');
        if (!id) throw new Error('Open an item from the announcements list to see its details.');
        const data = await get('announcement', { id });
        const item = data.announcement;
        const isCleanup = item.type === 'cleanup';
        const details = document.getElementById('announcement-details');
        const editLink = document.getElementById('edit-announcement-link');
        const completeForm = document.getElementById('complete-cleanup-event-form');
        const deleteForm = document.getElementById('delete-announcement-form');
        const pageTitle = document.getElementById('announcement-detail-page-title');
        const status = document.getElementById('announcement-detail-status');
        const isCompleted = Boolean(item.completed_at);
        if (pageTitle) pageTitle.textContent = isCleanup ? 'Clean-up event details' : 'Announcement details';
        if (details) {
            const isArchived = Number(item.is_archived) === 1;
            const images = Array.isArray(item.images) ? item.images : [];
            const photoGallery = images.length
                ? `<section class="announcement-detail-gallery" aria-label="Attached photos">
                    <div class="announcement-detail-section-heading">
                        <div><h3>Photos</h3><p>Images attached to this post</p></div>
                        <span>${images.length} ${images.length === 1 ? 'photo' : 'photos'}</span>
                    </div>
                    ${renderAnnouncementPhotoGallery(item, 'announcement-detail-photos')}
                </section>`
                : `<div class="announcement-detail-no-photos"><i data-lucide="image"></i><span>No photos were attached to this post.</span></div>`;
            const eventInformation = isCleanup
                ? `<section class="announcement-detail-info-card">
                    <h3>Event information</h3>
                    <div class="announcement-detail-info-row">
                        <span class="announcement-detail-info-icon"><i data-lucide="calendar-days"></i></span>
                        <span><small>Date and time</small><strong>${escapeHtml(dateTime(item.event_at))}</strong></span>
                    </div>
                    <div class="announcement-detail-info-row">
                        <span class="announcement-detail-info-icon"><i data-lucide="map-pin"></i></span>
                        <span><small>Location</small><strong>${escapeHtml(item.location || 'Not specified')}</strong></span>
                    </div>
                    <div class="announcement-detail-info-row">
                        <span class="announcement-detail-info-icon"><i data-lucide="users-round"></i></span>
                        <span><small>Participants</small><strong>${escapeHtml(item.participant_count)}</strong></span>
                    </div>
                    <div class="announcement-detail-info-row">
                        <span class="announcement-detail-info-icon"><i data-lucide="${isCompleted ? 'circle-check' : 'clock-3'}"></i></span>
                        <span><small>Completion status</small><strong>${isCompleted ? 'Completed' : 'Not marked completed'}</strong></span>
                    </div>
                </section>`
                : '';
            details.innerHTML = `<div class="announcement-detail-grid">
                <section class="announcement-detail-primary">
                    <div class="announcement-detail-heading">
                        <span class="announcement-type ${isCleanup ? 'event' : 'general'}">${isCleanup ? 'Clean-up event' : 'Announcement'}</span>
                        <h2>${escapeHtml(item.title)}</h2>
                        <p>${escapeHtml(item.description)}</p>
                    </div>
                    ${photoGallery}
                </section>
                <aside class="announcement-detail-sidebar">
                    <section class="announcement-detail-status-card">
                        <span class="announcement-detail-status-icon${isArchived ? ' archived' : ''}">
                            <i data-lucide="${isArchived ? 'archive' : 'check'}"></i>
                        </span>
                        <div><small>Post status</small><strong>${isArchived ? 'Archived' : 'Active'}</strong></div>
                    </section>
                    <section class="announcement-detail-info-card">
                        <h3>Post information</h3>
                        <div class="announcement-detail-info-row">
                            <span class="announcement-detail-info-icon"><i data-lucide="user-round"></i></span>
                            <span><small>Posted by</small><strong>${escapeHtml(item.author)}</strong></span>
                        </div>
                        <div class="announcement-detail-info-row">
                            <span class="announcement-detail-info-icon"><i data-lucide="clock-3"></i></span>
                            <span><small>Published</small><strong>${escapeHtml(dateTime(item.created_at))}</strong></span>
                        </div>
                    </section>
                    ${eventInformation}
                </aside>
            </div>`;
            if (window.lucide) window.lucide.createIcons();
        }
        if (editLink) {
            editLink.href = `admin-announcement-edit.html?id=${encodeURIComponent(item.id)}`;
            const editLabel = editLink.querySelector('span');
            if (editLabel) editLabel.textContent = isCleanup ? 'Edit event' : 'Edit announcement';
        }
        if (completeForm) {
            completeForm.hidden = !isCleanup || isCompleted;
            completeForm.action = `${api}?action=complete-cleanup-event`;
            completeForm.elements.namedItem('id').value = item.id;
            completeForm.addEventListener('submit', (event) => {
                if (!window.confirm(`Mark "${item.title}" as completed and notify participants?`)) {
                    event.preventDefault();
                }
            });
        }
        if (deleteForm) {
            deleteForm.action = `${api}?action=delete-announcement`;
            deleteForm.elements.namedItem('id').value = item.id;
            deleteForm.dataset.itemTitle = item.title;
        }
        const query = new URLSearchParams(location.search);
        if (status && query.get('completed') === '1') {
            status.textContent = 'The event is marked completed. Participants with activity notifications enabled have been notified.';
            status.hidden = false;
            history.replaceState(null, '', `${location.pathname}?id=${encodeURIComponent(item.id)}`);
        } else if (status && query.get('updated') === '1') {
            status.textContent = 'Changes saved successfully.';
            status.hidden = false;
            history.replaceState(null, '', `${location.pathname}?id=${encodeURIComponent(item.id)}`);
        }
    }

    async function loadAnnouncementEdit() {
        const id = new URLSearchParams(location.search).get('id');
        if (!id) throw new Error('Open an item from the announcements list to edit it.');
        const data = await get('announcement', { id });
        const item = data.announcement;
        const form = document.getElementById('edit-announcement-form');
        if (!form) return;

        form.action = `${api}?action=update-announcement`;
        form.method = 'post';
        form.elements.namedItem('id').value = item.id;
        form.elements.namedItem('type').value = item.type;
        form.elements.namedItem('title').value = item.title;
        form.elements.namedItem('description').value = item.description;
        const existingPhotos = document.getElementById('existing-announcement-photos');
        if (existingPhotos) {
            existingPhotos.innerHTML = item.images.length
                ? renderAnnouncementPhotoGallery(item, 'admin-existing-announcement-photos')
                : '<p class="muted">No photos attached yet.</p>';
        }
        initializeAnnouncementPhotoUpload(form, item.images.length);

        const dateField = form.elements.namedItem('date');
        const timeField = form.elements.namedItem('time');
        if (item.type === 'cleanup' && item.event_at) {
            const eventAt = String(item.event_at);
            dateField.value = eventAt.slice(0, 10);
            timeField.value = eventAt.slice(11, 16);
        }

        const eventFields = document.getElementById('event-fields');
        const eventDate = form.elements.namedItem('date');
        const eventTime = form.elements.namedItem('time');
        const updateEventFields = () => {
            const isCleanup = form.elements.namedItem('type').value === 'cleanup';
            eventFields.hidden = !isCleanup;
            eventDate.required = isCleanup;
            eventTime.required = isCleanup;
        };
        form.elements.namedItem('type').addEventListener('change', updateEventFields);
        updateEventFields();
        eventDate.min = item.event_at && String(item.event_at).slice(0, 10) < dateKey(new Date())
            ? String(item.event_at).slice(0, 10)
            : dateKey(new Date());

        const cancelLink = document.getElementById('cancel-announcement-edit');
        if (cancelLink) cancelLink.href = `admin-announcement-detail.html?id=${encodeURIComponent(item.id)}`;
    }

    async function loadAdminUsers(currentUser) {
        const params = new URLSearchParams(location.search);
        const query = params.get('q') || '';
        const role = params.get('role') || 'all';
        const status = params.get('status') || 'all';
        const data = await get('admin-users', {
            q: query,
            role,
            status,
            page: params.get('page') || '1',
        });
        const searchForm = document.getElementById('admin-user-search');
        const list = document.getElementById('admin-user-list');
        const pagination = document.getElementById('user-pagination');
        if (!searchForm || !list || !pagination) return data.users;

        searchForm.elements.namedItem('q').value = query;
        searchForm.elements.namedItem('role').value = role;
        searchForm.elements.namedItem('status').value = status;
        ['total', 'active', 'inactive'].forEach((key) => {
            const element = document.getElementById(`user-count-${key}`);
            if (element) element.textContent = Number(data.counts[key] || 0).toLocaleString();
        });
        const summary = document.getElementById('user-list-summary');
        if (summary) {
            summary.textContent = `${data.total} ${data.total === 1 ? 'account' : 'accounts'} match the selected filters.`;
        }

        if (!data.users.length) {
            list.innerHTML = '<p class="empty">No accounts match your search and selected filters.</p>';
        } else {
            list.innerHTML = data.users.map((account) => {
                const isActive = Number(account.is_active) === 1;
                const isCurrentUser = Number(account.id) === Number(currentUser.id);
                const roleLabel = account.role === 'admin' ? 'Administrator' : 'Resident';
                return `<article class="admin-user-item">
                    <div class="admin-user-main">
                        <div class="admin-user-heading">
                            <strong>${escapeHtml(account.full_name)}</strong>
                            <span class="admin-user-identity">@${escapeHtml(account.username)}</span>
                        </div>
                        <div class="admin-user-badges">
                            <span class="admin-user-badge${account.role === 'admin' ? ' role-admin' : ''}">${roleLabel}</span>
                            <span class="admin-user-badge${isActive ? '' : ' is-inactive'}">${isActive ? 'Active' : 'Inactive'}</span>
                            ${isCurrentUser ? '<span class="admin-user-badge">You</span>' : ''}
                        </div>
                        <div class="admin-user-meta">
                            <span>${escapeHtml(account.email)}</span>
                            <span>${escapeHtml(account.mobile)}</span>
                            <span>${escapeHtml(account.address)}</span>
                            <span>Joined ${escapeHtml(dateOnly(account.created_at))}</span>
                        </div>
                    </div>
                    <div class="admin-user-actions">
                        <button class="btn" type="button" data-edit-account="${escapeHtml(account.id)}">Edit</button>
                        ${isCurrentUser ? '' : `<button class="btn${isActive ? ' danger' : ' fill'}" type="button"
                            data-account-status="${escapeHtml(account.id)}" data-next-status="${isActive ? '0' : '1'}">
                            ${isActive ? 'Deactivate' : 'Reactivate'}
                        </button>`}
                    </div>
                </article>`;
            }).join('');
        }

        const pageNumber = Number(data.page) || 1;
        const totalPages = Number(data.total_pages) || 1;
        pagination.hidden = totalPages <= 1;
        if (totalPages > 1) {
            const pageUrl = (page) => {
                const pageParams = new URLSearchParams(location.search);
                pageParams.set('page', String(page));
                return `admin-users.html?${pageParams}`;
            };
            const previousLink = pageNumber > 1
                ? `<a class="btn" href="${pageUrl(pageNumber - 1)}">Previous</a>`
                : '';
            const nextLink = pageNumber < totalPages
                ? `<a class="btn" href="${pageUrl(pageNumber + 1)}">Next</a>`
                : '';
            pagination.innerHTML = `<p>Page ${pageNumber} of ${totalPages}</p><div>${previousLink}<span>${pageNumber} / ${totalPages}</span>${nextLink}</div>`;
        } else {
            pagination.innerHTML = '';
        }
        if (window.lucide) window.lucide.createIcons();
        return data.users;
    }

    function setUserManagementMessage(message, isError = false) {
        const status = document.getElementById('user-management-message');
        if (!status) return;
        status.textContent = message;
        status.classList.toggle('is-error', isError);
        status.hidden = !message;
    }

    function initializeAdminUserManagement(currentUser) {
        const form = document.getElementById('user-account-form');
        const list = document.getElementById('admin-user-list');
        if (!form || !list) return;
        const roleInput = form.elements.namedItem('role');
        const passwordInput = form.elements.namedItem('password');
        const cancelButton = document.getElementById('cancel-user-edit');
        let accounts = [];
        const refreshAccounts = async () => {
            accounts = await loadAdminUsers(currentUser) || [];
        };
        reloadAdminUsers = refreshAccounts;
        const resetForm = () => {
            form.reset();
            form.elements.namedItem('id').value = '0';
            roleInput.disabled = false;
            passwordInput.required = true;
            document.getElementById('user-form-title').textContent = 'Create an account';
            document.getElementById('user-form-description').textContent =
                'Set an initial password and share it with the account holder securely.';
            document.getElementById('user-password-label').textContent = 'Initial password';
            document.getElementById('user-password-help').textContent =
                'Use at least 8 characters. The password is stored as a hash.';
            document.getElementById('user-form-submit').textContent = 'Create account';
            cancelButton.hidden = true;
        };

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            const formData = new FormData(form);
            formData.set('role', roleInput.value);
            try {
                const response = await fetch(`${api}?action=admin-user-save`, {
                    method: 'POST',
                    body: new URLSearchParams(formData),
                    credentials: 'same-origin',
                });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || 'Unable to save this account.');
                resetForm();
                setUserManagementMessage(result.message);
                await refreshAccounts();
            } catch (error) {
                setUserManagementMessage(error.message || 'Unable to save this account.', true);
            }
        });

        cancelButton.addEventListener('click', resetForm);
        list.addEventListener('click', async (event) => {
            const button = event.target.closest('button[data-edit-account], button[data-account-status]');
            if (!button) return;
            if (button.hasAttribute('data-edit-account')) {
                const account = accounts.find((item) => Number(item.id) === Number(button.dataset.editAccount));
                if (!account) {
                    setUserManagementMessage('That account is no longer in the list. Refresh and try again.', true);
                    return;
                }
                form.elements.namedItem('id').value = account.id;
                form.elements.namedItem('full_name').value = account.full_name;
                form.elements.namedItem('username').value = account.username;
                form.elements.namedItem('email').value = account.email;
                form.elements.namedItem('mobile').value = account.mobile;
                form.elements.namedItem('address').value = account.address;
                roleInput.value = account.role;
                roleInput.disabled = Number(account.id) === Number(currentUser.id);
                passwordInput.value = '';
                passwordInput.required = false;
                document.getElementById('user-form-title').textContent = `Edit ${account.full_name}`;
                document.getElementById('user-form-description').textContent =
                    'Update profile details or assign a new password. Leave the password blank to keep it unchanged.';
                document.getElementById('user-password-label').textContent = 'New password (optional)';
                document.getElementById('user-password-help').textContent =
                    'If entered, use at least 8 characters. Passwords are stored as hashes.';
                document.getElementById('user-form-submit').textContent = 'Save account';
                cancelButton.hidden = false;
                setUserManagementMessage('');
                form.scrollIntoView({ behavior: 'smooth', block: 'start' });
                return;
            }

            const accountId = button.dataset.accountStatus;
            const nextStatus = button.dataset.nextStatus;
            const actionLabel = nextStatus === '0' ? 'deactivate' : 'reactivate';
            if (nextStatus === '0' &&
                !window.confirm('Deactivate this account? The account holder will lose access, but their reports and other history will be kept.')) {
                return;
            }
            try {
                const response = await fetch(`${api}?action=admin-user-status`, {
                    method: 'POST',
                    body: new URLSearchParams({ id: accountId, is_active: nextStatus }),
                    credentials: 'same-origin',
                });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || `Unable to ${actionLabel} this account.`);
                setUserManagementMessage(result.message);
                await refreshAccounts();
            } catch (error) {
                setUserManagementMessage(error.message || `Unable to ${actionLabel} this account.`, true);
            }
        });
        refreshAccounts().catch((error) => setUserManagementMessage(error.message, true));
    }

    async function loadActivities(joinedOnly) {
        const data = await get('activities', { upcoming: joinedOnly ? '' : '1' });
        const activities = data.activities.filter((item) => joinedOnly ? Number(item.joined) === 1 : Number(item.joined) !== 1);
        const container = document.querySelector('.main-content .grid');
        if (!container) return;
        const activityCount = document.getElementById('activity-count');
        if (activityCount) {
            activityCount.textContent = `${activities.length} ${activities.length === 1 ? 'activity' : 'activities'}`;
        }
        if (!activities.length) {
            container.innerHTML = joinedOnly
                ? `<div class="feed-empty-state">
                    <span class="feed-empty-icon"><i data-lucide="calendar-heart"></i></span>
                    <h3>No joined activities yet</h3>
                    <p>When you join a clean-up, its details will be easy to find here.</p>
                    <a href="cleanup-activities.html" class="btn fill">Explore activities</a>
                </div>`
                : `<div class="feed-empty-state">
                    <span class="feed-empty-icon"><i data-lucide="sprout"></i></span>
                    <h3>No upcoming activities</h3>
                    <p>There are no clean-ups scheduled right now. Check back soon for a chance to join in.</p>
                </div>`;
            animateContentArrival(container);
            if (window.lucide) window.lucide.createIcons();
            return;
        }
        container.innerHTML = activities.map((item) => {
            const completed = Boolean(item.completed_at);
            const activityLabel = completed ? 'Completed' : joinedOnly ? 'Joined activity' : 'Upcoming clean-up';
            const activityAction = completed
                ? `<span class="activity-completed-note"><i data-lucide="circle-check"></i> Completed ${escapeHtml(dateTime(item.completed_at))}</span>`
                : `<form action="${api}?action=${joinedOnly ? 'leave-activity' : 'join-activity'}" method="post">
                    <input type="hidden" name="id" value="${escapeHtml(item.id)}">
                    <button class="btn ${joinedOnly ? 'danger' : 'fill'}" type="submit"><i data-lucide="${joinedOnly ? 'log-out' : 'user-plus'}"></i>${joinedOnly ? 'Leave activity' : 'Join activity'}</button>
                </form>`;
            return `<details class="activity-card">
                <summary class="activity-card-summary">
                    ${renderAnnouncementThumbnail(item, 'activity-card-thumbnail', 'sprout')}
                    <span class="activity-summary-copy">
                        <span class="activity-label${completed ? ' completed' : ''}">${activityLabel}</span>
                        <span class="activity-summary-title">${escapeHtml(item.title)}</span>
                        <span class="activity-summary-date">${escapeHtml(dateTime(item.event_at))}</span>
                    </span>
                    <span class="activity-summary-chevron"><i data-lucide="chevron-down"></i></span>
                </summary>
                <div class="activity-card-details">
                    <p class="activity-description">${escapeHtml(item.description)}</p>
                    ${renderAnnouncementPhotoGallery(item, 'activity-announcement-photos')}
                    <div class="activity-details">
                        <p><i data-lucide="map-pin"></i><span>${escapeHtml(item.location || 'Location to be announced')}</span></p>
                        <p><i data-lucide="users"></i><span>${escapeHtml(item.participant_count)} joined</span></p>
                    </div>
                    <div class="activity-card-footer">
                        <span class="activity-detail-date"><i data-lucide="calendar-days"></i>${escapeHtml(dateTime(item.event_at))}</span>
                        ${activityAction}
                    </div>
                </div>
            </details>`;
        }).join('');
        animateContentArrival(container);
        if (window.lucide) window.lucide.createIcons();
    }

    function renderScheduleCalendar(schedules, canManage) {
        const monthHeading = document.getElementById('schedule-month');
        const weekContainer = document.getElementById('schedule-week');
        const dayHeading = document.getElementById('schedule-day-title');
        const scheduleList = document.getElementById('schedule-list');
        const showAllButton = document.getElementById('schedule-show-all');
        const todayButton = document.getElementById('schedule-today');
        const datePicker = document.getElementById('calendar-selected-date');
        const addButton = document.getElementById('show-schedule-form');
        const scheduleForm = document.getElementById('collection-form');
        if (!monthHeading || !weekContainer || !dayHeading || !scheduleList || !showAllButton || !todayButton || !datePicker) return;
        if (canManage && (!addButton || !scheduleForm)) return;

        const schedulesByDate = new Map();
        schedules.forEach((schedule) => {
            const key = String(schedule.collection_at).slice(0, 10);
            if (!schedulesByDate.has(key)) schedulesByDate.set(key, []);
            schedulesByDate.get(key).push(schedule);
        });

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        let selectedDate = new Date(today);
        let showAllSchedules = false;

        function toDateKey(date) {
            return dateKey(date);
        }

        function parseDateKey(value) {
            const [year, month, day] = value.split('-').map(Number);
            return new Date(year, month - 1, day);
        }

        function formattedDate(date, options) {
            return new Intl.DateTimeFormat(undefined, options).format(date);
        }

        function toggleForm(show) {
            if (!canManage) return;
            scheduleForm.hidden = !show;
            addButton.setAttribute('aria-expanded', String(show));
            if (show) {
                const scheduleDate = scheduleForm.elements.namedItem('date');
                scheduleDate.min = toDateKey(today);
                scheduleDate.value = toDateKey(selectedDate < today ? today : selectedDate);
                scheduleForm.elements.namedItem('type').focus();
            }
        }

        function render() {
            const selectedKey = toDateKey(selectedDate);
            const selectedSchedules = schedulesByDate.get(selectedKey) || [];
            const listedSchedules = showAllSchedules ? schedules : selectedSchedules;
            const isToday = selectedKey === toDateKey(today);
            monthHeading.textContent = formattedDate(selectedDate, { month: 'long', year: 'numeric' });
            datePicker.value = selectedKey;
            todayButton.textContent = isToday
                ? 'Today'
                : formattedDate(selectedDate, { month: 'short', day: 'numeric' });
            todayButton.setAttribute('aria-label', isToday ? 'Today' : 'Return to today');
            todayButton.title = isToday ? 'Today' : 'Return to today';
            dayHeading.textContent = showAllSchedules
                ? `All Collection Schedules (${schedules.length})`
                : isToday
                    ? "Today's Collections"
                    : `Collections for ${formattedDate(selectedDate, { weekday: 'long', month: 'long', day: 'numeric' })}`;
            showAllButton.textContent = showAllSchedules ? 'Show selected day' : 'Show all schedules';
            showAllButton.setAttribute('aria-pressed', String(showAllSchedules));

            const weekStart = new Date(selectedDate);
            weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
            const dayButtons = [];
            for (let index = 0; index < 7; index += 1) {
                const day = new Date(weekStart);
                day.setDate(weekStart.getDate() + index);
                const key = toDateKey(day);
                const daySchedules = schedulesByDate.get(key) || [];
                const button = document.createElement('button');
                button.type = 'button';
                button.className = `schedule-day${key === selectedKey ? ' selected' : ''}${daySchedules.length ? ' has-schedule' : ''}`;
                button.setAttribute('aria-pressed', String(key === selectedKey));
                button.setAttribute('aria-label',
                    `${formattedDate(day, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}${daySchedules.length ? `, ${daySchedules.length} collection${daySchedules.length === 1 ? '' : 's'}` : ''}`);
                button.innerHTML = `<span>${escapeHtml(formattedDate(day, { weekday: 'short' }))}</span><strong>${day.getDate()}</strong>`;
                button.addEventListener('click', () => {
                    selectedDate = day;
                    showAllSchedules = false;
                    render();
                });
                dayButtons.push(button);
            }
            weekContainer.replaceChildren(...dayButtons);

            if (!listedSchedules.length) {
                scheduleList.innerHTML = showAllSchedules
                    ? '<p class="empty">No collection schedules have been added.</p>'
                    : '<p class="empty">No collections scheduled for this day.</p>';
            } else {
                const now = new Date();
                scheduleList.innerHTML = listedSchedules.map((item) => {
                    const collectionDate = new Date(String(item.collection_at).replace(' ', 'T'));
                    const isUpcoming = collectionDate >= now;
                    const time = formattedDate(collectionDate, { hour: 'numeric', minute: '2-digit' });
                    const date = formattedDate(collectionDate, {
                        weekday: 'short',
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric'
                    });
                    return `<article class="schedule-collection">
                        <div class="schedule-collection-icon"><i data-lucide="trash-2"></i></div>
                        <div class="schedule-collection-details">
                            <h3>${escapeHtml(item.waste_type)}</h3>
                            <p>${showAllSchedules ? `${escapeHtml(date)} &middot; ` : ''}${escapeHtml(item.location)} &middot; ${escapeHtml(time)}</p>
                        </div>
                        <span class="schedule-badge${isUpcoming ? '' : ' completed'}">${isUpcoming ? 'Upcoming' : 'Completed'}</span>
                        ${canManage ? `<form action="${api}?action=delete-schedule" method="post">
                            <input type="hidden" name="id" value="${escapeHtml(item.id)}">
                            <button class="btn danger" type="submit">Delete</button>
                        </form>` : ''}
                    </article>`;
                }).join('');
            }
            if (window.lucide) window.lucide.createIcons();
        }

        document.getElementById('previous-week').addEventListener('click', () => {
            selectedDate.setDate(selectedDate.getDate() - 7);
            showAllSchedules = false;
            render();
        });
        document.getElementById('next-week').addEventListener('click', () => {
            selectedDate.setDate(selectedDate.getDate() + 7);
            showAllSchedules = false;
            render();
        });
        todayButton.addEventListener('click', () => {
            selectedDate = new Date(today);
            showAllSchedules = false;
            render();
        });
        datePicker.addEventListener('change', () => {
            if (datePicker.value) {
                selectedDate = parseDateKey(datePicker.value);
                showAllSchedules = false;
                render();
            }
        });
        showAllButton.addEventListener('click', () => {
            showAllSchedules = !showAllSchedules;
            render();
        });
        if (canManage) {
            addButton.addEventListener('click', () => toggleForm(scheduleForm.hidden));
            document.getElementById('cancel-schedule').addEventListener('click', () => toggleForm(false));
            document.getElementById('dismiss-schedule').addEventListener('click', () => toggleForm(false));
        }
        render();
    }

    async function loadSchedules() {
        const data = await get('schedules', page === 'waste-guide.html' ? { future: '1' } : {});
        if (page === 'admin-schedule.html' || page === 'schedule.html') {
            renderScheduleCalendar(data.schedules, page === 'admin-schedule.html');
            return;
        }
        const container = document.querySelector('.section-title + .content-card');
        if (!container) return;
        const now = Date.now();
        const upcomingSchedules = data.schedules.filter((item) => {
            const collectionTime = new Date(String(item.collection_at).replace(' ', 'T')).getTime();
            return Number.isFinite(collectionTime) && collectionTime >= now;
        });
        if (!upcomingSchedules.length) {
            container.innerHTML = '<p class="empty">No upcoming collection schedules.</p>';
            return;
        }
        container.innerHTML = upcomingSchedules.map((item) => `<div class="report-item">
            <div><h4>${escapeHtml(item.waste_type)}</h4><p>${escapeHtml(item.location)} &middot; ${escapeHtml(dateTime(item.collection_at))}</p></div>
        </div>`).join('');
    }

    function loadProfileAvatar(user) {
        const avatarInitials = document.getElementById('profile-avatar-initials');
        const avatarImage = document.getElementById('profile-photo-image');
        if (avatarInitials) {
            avatarInitials.textContent = user.full_name
                .trim()
                .split(/\s+/)
                .slice(0, 2)
                .map((part) => part.charAt(0).toUpperCase())
                .join('');
        }
        if (avatarImage) {
            avatarImage.addEventListener('load', () => {
                avatarImage.hidden = false;
                if (avatarInitials) avatarInitials.hidden = true;
            }, { once: true });
            avatarImage.addEventListener('error', () => {
                avatarImage.hidden = true;
                if (avatarInitials) avatarInitials.hidden = false;
            }, { once: true });
            avatarImage.src = `${api}?action=profile-image&v=${Date.now()}`;
        }
    }

    async function loadProfile(user) {
        const form = document.querySelector('.main-content form.profile-form');
        if (form) {
            const fields = { fullname: user.full_name, username: user.username, mobile: user.mobile, email: user.email, address: user.address };
            Object.entries(fields).forEach(([name, value]) => {
                const field = form.elements.namedItem(name);
                if (field) field.value = value;
            });
        }
        if (page === 'profile.html') {
            const displayName = document.getElementById('profile-display-name');
            const displayUsername = document.getElementById('profile-display-username');
            if (displayName) displayName.textContent = user.full_name;
            if (displayUsername) displayUsername.textContent = `@${user.username}`;
            loadProfileAvatar(user);
        }
        const heading = document.querySelector('.welcome-text h1');
        if (page === 'index.html' && heading) heading.textContent = `Good day, ${user.username}!`;
        if (page === 'profile.html') {
            const data = await get('dashboard');
            const stats = document.querySelectorAll('.dashboard-stats .stat-card h2');
            if (stats[0]) stats[0].textContent = data.total;
            if (stats[1]) stats[1].textContent = data.joined_count;
        }
    }

    async function loadNotifications() {
        const data = await get('notifications');
        const unreadNotifications = Number(data.unread_count);
        updateNotificationBadge(unreadNotifications);
        const container = document.getElementById('notification-list');
        if (!container) return;
        const count = document.getElementById('notification-count');
        if (count) {
            count.textContent = `${unreadNotifications} unread`;
            count.dataset.unreadCount = String(unreadNotifications);
        }
        container.innerHTML = data.notifications.length
            ? data.notifications.map((item) => {
                const title = String(item.title).toLowerCase();
                const icon = title.includes('report status')
                    ? 'clipboard-check'
                    : title.includes('report')
                        ? 'file-text'
                        : title.includes('clean-up')
                            ? 'sprout'
                            : 'bell';
                const isUnread = !item.read_at;
                return `<details class="notification-card${isUnread ? ' is-unread' : ''}" data-item-id="${escapeHtml(item.id)}" data-read="${isUnread ? '0' : '1'}">
                    <summary class="notification-card-summary">
                            <span class="notification-icon"><i data-lucide="${icon}"></i></span>
                            <span class="notification-content">
                                <span class="notification-card-heading">
                                    <span class="notification-title">${escapeHtml(item.title)}</span>
                                    ${isUnread ? '<span class="unread-indicator">Unread</span>' : ''}
                                </span>
                                <time>${escapeHtml(dateTime(item.created_at))}</time>
                            </span>
                            <span class="notification-chevron"><i data-lucide="chevron-down"></i></span>
                    </summary>
                    <div class="notification-card-details">
                            <p>${escapeHtml(item.message)}</p>
                    </div>
                </details>`;
            }).join('')
            : `<div class="feed-empty-state">
                <span class="feed-empty-icon"><i data-lucide="bell"></i></span>
                <h3>You’re all caught up</h3>
                <p>When there are updates about your reports or activities, you’ll find them here.</p>
            </div>`;
        animateContentArrival(container);
        if (window.lucide) window.lucide.createIcons();
    }

    function updateNotificationBadge(unreadCount) {
        document.querySelectorAll('a[href="notifications.html"]').forEach((link) => {
            let badge = link.querySelector('.notification-badge');
            if (unreadCount <= 0) {
                if (badge) badge.remove();
                link.removeAttribute('aria-label');
                return;
            }
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'notification-badge';
                badge.setAttribute('aria-hidden', 'true');
                link.appendChild(badge);
            }
            badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
            link.setAttribute('aria-label', `Notifications, ${unreadCount} unread`);
        });
    }

    async function loadUserPreferences() {
        const settings = document.getElementById('user-preferences-form');
        if (!settings) return;
        settings.addEventListener('submit', (event) => event.preventDefault());
        const preferenceFields = ['report_updates', 'announcement_updates', 'activity_updates'];
        const notificationFields = preferenceFields
            .map((field) => settings.querySelector(`[name="${field}"]`))
            .filter((field) => field instanceof HTMLInputElement);
        if (notificationFields.length) {
            const { preferences } = await get('user-preferences');
            notificationFields.forEach((field) => {
                field.checked = preferences[field.name];
            });
        }
        const theme = settings.querySelector('[name="theme"]');
        const textSize = settings.querySelector('[name="text_size"]');
        const feedback = document.getElementById('settings-feedback');
        if (!(theme instanceof HTMLSelectElement) || !(textSize instanceof HTMLSelectElement)) return;
        theme.value = localStorage.getItem('kalinisan-theme') || 'light';
        textSize.value = localStorage.getItem('kalinisan-text-size') || 'normal';

        const saveAppearance = () => {
            localStorage.setItem('kalinisan-theme', theme.value);
            localStorage.setItem('kalinisan-text-size', textSize.value);
            applyDisplaySettings(theme.value, textSize.value);
            if (feedback) {
                feedback.textContent = 'Appearance updated.';
                feedback.classList.remove('is-error');
                feedback.hidden = false;
            }
        };
        theme.addEventListener('change', saveAppearance);
        textSize.addEventListener('change', saveAppearance);

        notificationFields.forEach((control) => {
            control.addEventListener('change', () => {
                const sequence = ++preferenceSaveSequence;
                const body = new URLSearchParams();
                preferenceFields.forEach((name) => {
                    body.set(name, settings.querySelector(`[name="${name}"]`).checked ? '1' : '0');
                });
                if (feedback) {
                    feedback.textContent = 'Saving notification preferences...';
                    feedback.classList.remove('is-error');
                    feedback.hidden = false;
                }

                preferenceSaveQueue = preferenceSaveQueue.catch(() => {}).then(async () => {
                    const response = await fetch(`${api}?action=user-preferences`, {
                        method: 'POST',
                        body,
                        credentials: 'same-origin'
                    });
                    const result = await response.json();
                    if (!response.ok) throw new Error(result.error || 'Unable to save notification preferences.');
                    if (feedback && sequence === preferenceSaveSequence) {
                        feedback.textContent = result.message || 'Notification preferences saved.';
                        feedback.classList.remove('is-error');
                        feedback.hidden = false;
                    }
                }).catch((error) => {
                    if (feedback && sequence === preferenceSaveSequence) {
                        feedback.textContent = error.message || 'Unable to save notification preferences.';
                        feedback.classList.add('is-error');
                        feedback.hidden = false;
                    }
                });
            });
        });
    }

    function updateUnreadCount(selector, cardSelector) {
        const badge = document.querySelector(selector);
        if (!badge) return;
        const hasServerTrackedCount = selector === '#announcement-count' || selector === '#notification-count';
        const unreadCount = hasServerTrackedCount
            ? Math.max(0, (Number(badge.dataset.unreadCount) || 0) - 1)
            : document.querySelectorAll(`${cardSelector}.is-unread`).length;
        if (hasServerTrackedCount) badge.dataset.unreadCount = String(unreadCount);
        badge.textContent = `${unreadCount} unread`;
        if (selector === '#notification-count') updateNotificationBadge(unreadCount);
    }

    async function markFeedItemRead(card, action, countSelector, cardSelector) {
        if (!card || card.dataset.read !== '0') return;
        card.dataset.read = 'pending';
        try {
            const response = await fetch(`${api}?action=${action}`, {
                method: 'POST',
                body: new URLSearchParams({ id: card.dataset.itemId }),
                credentials: 'same-origin'
            });
            const result = await response.json();
            if (response.status === 401) {
                location.href = 'login.html';
                throw new Error('redirecting');
            }
            if (!response.ok) throw new Error(result.error || 'Unable to update read status.');
            card.dataset.read = '1';
            card.classList.remove('is-unread');
            const unreadIndicator = card.querySelector('.unread-indicator');
            if (unreadIndicator) unreadIndicator.remove();
            updateUnreadCount(countSelector, cardSelector);
        } catch (error) {
            card.dataset.read = '0';
            if (error.message !== 'redirecting') showError(error);
        }
    }

    async function loadReportMap(initialReport = null) {
        const mapElement = document.getElementById('report-map');
        const status = document.getElementById('map-status');
        const statusText = document.getElementById('map-status-text');
        const submitButton = document.querySelector('.main-content form button[type="submit"]');
        const locationField = document.getElementById('location');
        const addressDisplay = document.getElementById('location-display');
        const latitudeField = document.getElementById('latitude');
        const longitudeField = document.getElementById('longitude');
        if (!mapElement || !status || !submitButton || !locationField || !addressDisplay ||
            !latitudeField || !longitudeField) return;

        const mapPanel = document.getElementById('report-map-panel');
        const openMapButton = document.getElementById('open-report-map');
        let map = null;
        if (mapPanel && openMapButton) {
            openMapButton.addEventListener('click', () => {
                mapPanel.hidden = !mapPanel.hidden;
                const isOpen = !mapPanel.hidden;
                openMapButton.setAttribute('aria-expanded', String(isOpen));
                openMapButton.textContent = isOpen ? 'Close map' : 'Pick on map';
                if (isOpen && map) window.requestAnimationFrame(() => map.invalidateSize());
            });
        }
        if (!window.L) {
            setMapStatus('The map library did not load. Check your internet connection and try again.', 'invalid');
            submitButton.disabled = true;
            return;
        }

        const initialLatitude = Number(initialReport && initialReport.latitude);
        const initialLongitude = Number(initialReport && initialReport.longitude);
        const hasInitialLocation = Boolean(initialReport) &&
            initialReport.latitude !== null && initialReport.longitude !== null &&
            Number.isFinite(initialLatitude) && Number.isFinite(initialLongitude);
        const caleroCenter = [14.2866761, 122.6794656];
        const caleroZoom = 16;
        const initialPosition = hasInitialLocation
            ? [initialLatitude, initialLongitude]
            : caleroCenter;
        map = L.map(mapElement).setView(initialPosition, hasInitialLocation ? 17 : caleroZoom);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
        }).addTo(map);
        const resetMapButton = document.getElementById('reset-report-map');
        if (resetMapButton) {
            resetMapButton.addEventListener('click', () => map.setView(caleroCenter, caleroZoom));
        }
        let marker = null;
        let acceptedPosition = null;
        let acceptedLocation = '';
        let lookupId = 0;
        let lastLookupAt = 0;
        let lookupQueue = Promise.resolve();

        function setMapStatus(message, state) {
            const target = statusText || status;
            target.textContent = message;
            status.classList.remove('is-checking', 'is-valid', 'is-invalid', 'is-idle');
            status.classList.add(`is-${state}`);
            const previousIcon = status.querySelector('svg, i');
            if (previousIcon) {
                const icon = document.createElement('i');
                icon.setAttribute('data-lucide', state === 'valid'
                    ? 'circle-check'
                    : state === 'invalid'
                        ? 'circle-alert'
                        : state === 'checking'
                            ? 'loader-circle'
                            : 'map-pin');
                previousIcon.replaceWith(icon);
                if (window.lucide) window.lucide.createIcons();
            }
        }

        async function reverseGeocode(position, zoom, thisLookup) {
            const wait = Math.max(0, 1100 - (Date.now() - lastLookupAt));
            if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait));
            if (thisLookup !== lookupId) return null;

            lastLookupAt = Date.now();
            const url = new URL('https://nominatim.openstreetmap.org/reverse');
            url.search = new URLSearchParams({
                format: 'jsonv2',
                lat: position.lat,
                lon: position.lng,
                zoom,
                addressdetails: 1
            });
            const response = await fetch(url, { headers: { Accept: 'application/json' } });
            if (!response.ok) throw new Error('OpenStreetMap could not check this point. Try again later.');
            return response.json();
        }

        function rejectPin(message) {
            if (marker && acceptedPosition) {
                marker.setLatLng(acceptedPosition);
                locationField.value = acceptedLocation;
                latitudeField.value = acceptedPosition.lat.toFixed(7);
                longitudeField.value = acceptedPosition.lng.toFixed(7);
                addressDisplay.value = acceptedLocation;
                submitButton.disabled = false;
                setMapStatus(`${message} The previous valid location was restored.`, 'valid');
            } else if (marker) {
                map.removeLayer(marker);
                marker = null;
                setMapStatus(message, 'invalid');
            } else {
                setMapStatus(message, 'invalid');
            }
            updateReportSteps();
        }

        function checkAddress(position) {
            const thisLookup = ++lookupId;
            locationField.value = '';
            latitudeField.value = '';
            longitudeField.value = '';
            addressDisplay.value = '';
            submitButton.disabled = true;
            setMapStatus('Checking this location with OpenStreetMap...', 'checking');
            updateReportSteps();

            lookupQueue = lookupQueue.then(async () => {
                if (thisLookup !== lookupId) return;
                const detailedResult = await reverseGeocode(position, 18, thisLookup);
                if (!detailedResult || thisLookup !== lookupId) return;
                const municipalityResult = await reverseGeocode(position, 12, thisLookup);
                if (!municipalityResult || thisLookup !== lookupId) return;

                const detailedAddress = [
                    detailedResult.display_name,
                    ...Object.values(detailedResult.address || {})
                ].filter(Boolean).join(', ');
                const municipalityAddress = [
                    municipalityResult.display_name,
                    ...Object.values(municipalityResult.address || {})
                ].filter(Boolean).join(', ');
                if (thisLookup !== lookupId) return;
                if (!/\bCalero\b/i.test(detailedAddress) || !/\bJose Panganiban\b/i.test(municipalityAddress)) {
                    rejectPin('OpenStreetMap did not identify this point as Calero, Jose Panganiban. Choose another point.');
                    return;
                }

                const municipalityDetails = municipalityResult.address || {};
                const municipality = municipalityDetails.town ||
                    municipalityDetails.city ||
                    municipalityDetails.municipality ||
                    'Jose Panganiban';
                locationField.value = `${detailedResult.display_name} (${municipality})`;
                acceptedPosition = L.latLng(position.lat, position.lng);
                acceptedLocation = locationField.value;
                latitudeField.value = position.lat.toFixed(7);
                longitudeField.value = position.lng.toFixed(7);
                addressDisplay.value = locationField.value;
                setMapStatus('OpenStreetMap identifies this address as Calero, Jose Panganiban. The check is approximate, not an official boundary.', 'valid');
                submitButton.disabled = false;
                updateReportSteps();
            }).catch((error) => {
                if (thisLookup === lookupId) rejectPin(error.message);
            });
        }

        function placePin(position) {
            if (!marker) {
                marker = L.marker(position, { draggable: true }).addTo(map);
                marker.on('dragend', () => checkAddress(marker.getLatLng()));
            } else {
                marker.setLatLng(position);
            }
            checkAddress(marker.getLatLng());
        }

        map.on('click', (event) => placePin(event.latlng));
        if (hasInitialLocation && initialReport.location) {
            marker = L.marker(initialPosition, { draggable: true }).addTo(map);
            marker.on('dragend', () => checkAddress(marker.getLatLng()));
            acceptedPosition = L.latLng(initialLatitude, initialLongitude);
            acceptedLocation = initialReport.location;
            locationField.value = acceptedLocation;
            latitudeField.value = initialLatitude.toFixed(7);
            longitudeField.value = initialLongitude.toFixed(7);
            addressDisplay.value = acceptedLocation;
            submitButton.disabled = false;
            setMapStatus('Current report location is selected. Click the map or drag the pin to change it.', 'valid');
        } else {
            setMapStatus('Click the map to place a pin. OpenStreetMap will check the address.', 'idle');
        }
        updateReportSteps();
    }

    function renderReportComments(comments = []) {
        const container = document.getElementById('report-comment-list');
        if (!container) return;
        const emptyMessage = page === 'admin-report-detail.html'
            ? 'No comments yet. Send the resident an update.'
            : 'No updates from the admin yet.';
        container.innerHTML = comments.length
            ? comments.map((comment) => `<article class="report-comment">
                <div class="report-comment-meta">
                    <strong>${escapeHtml(comment.author_name)}</strong>
                    <time>${escapeHtml(dateTime(comment.created_at))}</time>
                </div>
                <p>${escapeHtml(comment.message)}</p>
            </article>`).join('')
            : `<p class="muted report-comment-empty">${emptyMessage}</p>`;
    }

    async function loadReportDetail() {
        const id = new URLSearchParams(location.search).get('id');
        if (!id) throw new Error('Open a report from the reports list to see its details.');
        const data = await get('report', { id });
        const report = data.report;
        renderReportComments(report.comments || []);
        const heading = document.querySelector('.welcome-text h1');
        if (heading) heading.textContent = report.category;
        const details = document.querySelector('.main-content .detail');
        const savedPhotoAnalyses = report.photo_analyses || [];
        const photoAnalysisHtml = savedPhotoAnalyses.length
            ? `<section class="photo-analysis saved-analysis"><h3>Photo analysis <span class="muted">(AI suggestion)</span></h3><p><strong>Best overall category:</strong> ${escapeHtml(report.ai_suggested_category || 'Other')}</p><div class="photo-analysis-list">${savedPhotoAnalyses.map((analysis) => `<article class="analysis-observation photo-analysis-item"><h4>Photo #${escapeHtml(analysis.photo_number)}</h4><span class="analysis-label">PHOTO CATEGORY</span><p>${escapeHtml(analysis.suggested_category)}</p><span class="analysis-label">WHAT IT MAY SHOW</span><p>${escapeHtml(analysis.scenario)}</p><span class="analysis-label">POSSIBLE WASTE TYPE</span><p>${escapeHtml(analysis.waste_type || 'Unclear')}</p><span class="analysis-label">POSSIBLE SOLUTION</span><p>${escapeHtml(analysis.solution)}</p></article>`).join('')}</div></section>`
            : report.ai_scenario
                ? `<section class="photo-analysis saved-analysis"><h3>Photo analysis <span class="muted">(AI suggestion)</span></h3><p><strong>Suggested category:</strong> ${escapeHtml(report.ai_suggested_category || 'Other')}</p><p><strong>Scenario:</strong> ${escapeHtml(report.ai_scenario)}</p><p><strong>Possible waste type:</strong> ${escapeHtml(report.ai_waste_type || 'Unclear')}</p><p><strong>Possible solution:</strong> ${escapeHtml(report.ai_solution)}</p></section>`
                : '';
        if (details) {
            details.innerHTML = `<p><strong>Location:</strong> ${escapeHtml(report.location)}</p><p><strong>Date:</strong> ${escapeHtml(dateTime(report.created_at))}</p><p><strong>Reported by:</strong> ${escapeHtml(report.full_name)} &middot; ${escapeHtml(report.mobile)}</p><p><strong>Description:</strong> ${escapeHtml(report.description)}</p>${photoAnalysisHtml}<p><strong>Status:</strong> <span class="status ${statusClass(report.status)}">${escapeHtml(report.status)}</span></p>${renderReportImages(report, true)}`;
        }
        const detailActions = document.querySelector('.report-detail-actions');
        if (page === 'report-detail.html' && report.status === 'Pending' && detailActions) {
            const editLink = document.createElement('a');
            editLink.href = `report-edit.html?id=${encodeURIComponent(report.id)}`;
            editLink.className = 'report-btn';
            editLink.textContent = 'Edit report';
            detailActions.prepend(editLink);
        }
        const commentReportId = document.getElementById('report-comment-report-id');
        if (commentReportId) commentReportId.value = report.id;
        const statusForm = document.getElementById('report-status-form');
        if (statusForm) {
            statusForm.action = `${api}?action=update-report`;
            statusForm.method = 'post';
            const hidden = document.createElement('input');
            hidden.type = 'hidden';
            hidden.name = 'id';
            hidden.value = report.id;
            statusForm.append(hidden);
            statusForm.elements.namedItem('status').value = report.status;
        }
        const deleteLink = document.querySelector('.main-content a.btn.danger');
        if (deleteLink) {
            const form = document.createElement('form');
            form.action = `${api}?action=delete-report`;
            form.method = 'post';
            form.innerHTML = `<input type="hidden" name="id" value="${escapeHtml(report.id)}"><button class="btn danger" type="submit">Delete report</button>`;
            deleteLink.replaceWith(form);
        }
    }

    async function loadReportEdit() {
        const id = new URLSearchParams(location.search).get('id');
        if (!id) throw new Error('Open a report from My Reports to edit it.');
        const data = await get('report', { id });
        const report = data.report;
        const form = document.getElementById('edit-report-form');
        if (!form) return;

        if (report.status !== 'Pending') {
            form.remove();
            const message = document.getElementById('edit-report-status');
            if (message) message.textContent = 'Only pending reports can be edited.';
            return;
        }

        form.action = `${api}?action=edit-report`;
        form.method = 'post';
        form.elements.namedItem('id').value = report.id;
        form.elements.namedItem('category').value = report.category;
        form.elements.namedItem('description').value = report.description;

        const currentPhotos = document.getElementById('current-report-photos');
        if (currentPhotos) {
            currentPhotos.innerHTML = report.images.length
                ? renderReportImages(report, true)
                : '<p class="muted">No photos attached.</p>';
        }
        await loadReportMap(report);
    }

    document.addEventListener('submit', async (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.action.includes('api.php')) return;
        event.preventDefault();
        const action = new URL(form.action, location.href).searchParams.get('action') || '';
        if (action.startsWith('delete-')) {
            const subject = action.slice('delete-'.length).replace(/-/g, ' ');
            const title = form.dataset.itemTitle;
            const target = title ? `"${title}"` : `this ${subject}`;
            if (!window.confirm(`Permanently delete ${target}? This cannot be undone.`)) return;
        }
        const authFeedback = form.querySelector('#auth-feedback');
        if (authFeedback) authFeedback.hidden = true;
        const commentFeedback = form.querySelector('#report-comment-feedback');
        if (commentFeedback) {
            commentFeedback.hidden = true;
            commentFeedback.classList.remove('is-error');
        }
        try {
            const response = await fetch(form.action, {
                method: 'POST',
                body: new FormData(form),
                credentials: 'same-origin'
            });
            if (response.redirected) {
                location.href = response.url;
                return;
            }
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'The request could not be completed.');
            if (action === 'add-report-comment') {
                const messageInput = form.elements.namedItem('message');
                if (messageInput instanceof HTMLTextAreaElement) messageInput.value = '';
                renderReportComments(result.comments);
                if (commentFeedback) {
                    commentFeedback.textContent = result.message || 'Comment sent to the resident.';
                    commentFeedback.hidden = false;
                }
                return;
            }
            window.alert(result.message || 'Saved.');
            if (form.action.includes('update-profile')) location.reload();
        } catch (error) {
            if (commentFeedback) {
                commentFeedback.textContent = error.message || 'The comment could not be sent.';
                commentFeedback.classList.add('is-error');
                commentFeedback.hidden = false;
            } else if (authFeedback) {
                authFeedback.textContent = error.message || 'The request could not be completed.';
                authFeedback.hidden = false;
            } else {
                showError(error);
            }
        }
    });

    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const passwordToggle = event.target.closest('#toggle-password');
        if (passwordToggle) {
            const passwordInput = document.getElementById(passwordToggle.getAttribute('aria-controls'));
            if (passwordInput instanceof HTMLInputElement) {
                const showPassword = passwordInput.type === 'password';
                passwordInput.type = showPassword ? 'text' : 'password';
                passwordToggle.setAttribute('aria-pressed', String(showPassword));
                passwordToggle.setAttribute('aria-label', showPassword ? 'Hide password' : 'Show password');
                passwordInput.focus();
            }
            return;
        }
        const logoutLink = event.target.closest('a.logout, a[href*="action=logout"]');
        if (logoutLink && !window.confirm('Are you sure you want to log out?')) {
            event.preventDefault();
        }
    }, true);

    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const announcementSummary = event.target.closest('.community-announcement-summary');
        if (announcementSummary) {
            markFeedItemRead(
                announcementSummary.closest('.community-announcement-card'),
                'mark-announcement-read',
                '#announcement-count',
                '.community-announcement-card'
            );
            return;
        }
        const notificationSummary = event.target.closest('.notification-card-summary');
        if (notificationSummary) {
            markFeedItemRead(
                notificationSummary.closest('.notification-card'),
                'mark-notification-read',
                '#notification-count',
                '.notification-card'
            );
        }
    });

    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const pageButton = event.target.closest('[data-announcement-page]');
        if (pageButton && (page === 'announcements.html' || page === 'admin-announcements.html')) {
            event.preventDefault();
            const target = new URL(location.href);
            target.searchParams.set('page', pageButton.dataset.announcementPage || '1');
            history.pushState(null, '', target);
            loadAnnouncements(adminPage).catch(showError);
            return;
        }
        if (page !== 'admin-announcements.html') return;
        if (event.target.closest('#clear-announcement-search')) {
            event.preventDefault();
            const target = new URL(location.href);
            target.searchParams.delete('q');
            target.searchParams.delete('page');
            history.pushState(null, '', target);
            loadAnnouncements(true).catch(showError);
            return;
        }
        const tab = event.target.closest('.announcement-status-tabs a, .announcement-type-tabs a');
        if (!tab) return;

        const target = new URL(tab.href);
        if (target.origin !== location.origin || target.pathname !== location.pathname) return;

        const current = new URL(location.href);
        if (tab.closest('.announcement-status-tabs') && current.searchParams.get('type')) {
            target.searchParams.set('type', current.searchParams.get('type'));
        }
        if (tab.closest('.announcement-type-tabs') && current.searchParams.get('archived') === '1') {
            target.searchParams.set('archived', '1');
        }
        if (current.searchParams.get('q')) target.searchParams.set('q', current.searchParams.get('q'));
        target.searchParams.delete('page');
        event.preventDefault();
        history.pushState(null, '', target);
        loadAnnouncements(true).catch(showError);
    });

    document.addEventListener('submit', (event) => {
        if (!(event.target instanceof HTMLFormElement) ||
            page !== 'admin-announcements.html' ||
            event.target.id !== 'announcement-search-form') {
            return;
        }
        event.preventDefault();
        const searchInput = event.target.elements.namedItem('q');
        const target = new URL(location.href);
        const search = searchInput.value.trim();
        if (search) target.searchParams.set('q', search);
        else target.searchParams.delete('q');
        target.searchParams.delete('page');
        history.pushState(null, '', target);
        loadAnnouncements(true).catch(showError);
    });

    window.addEventListener('popstate', () => {
        if (page === 'admin-announcements.html' || page === 'announcements.html') {
            loadAnnouncements(adminPage).catch(showError);
        }
        if (page === 'admin-users.html') {
            if (reloadAdminUsers) reloadAdminUsers().catch((error) => setUserManagementMessage(error.message, true));
        }
    });

    async function start() {
        applyDisplaySettings(
            localStorage.getItem('kalinisan-theme') || 'light',
            localStorage.getItem('kalinisan-text-size') || 'normal'
        );
        initializeAddressPickers();
        document.querySelectorAll('.nav-link.logout').forEach((link) => { link.href = `${api}?action=logout`; });
        document.querySelectorAll('.auth-box form').forEach((form) => {
            if (page === 'login.html') {
                form.action = `${api}?action=login`;
                form.method = 'post';
            }
            if (page === 'register.html') {
                form.action = `${api}?action=register`;
                form.method = 'post';
            }
        });
        if (page === 'login.html' && new URLSearchParams(location.search).get('registered') === '1') {
            const success = document.getElementById('auth-success');
            if (success) {
                success.hidden = false;
                history.replaceState(null, '', location.pathname);
            }
        }
        if (page === 'login.html') {
            const session = await get('me', {}, true);
            if (session) {
                location.replace(session.user.role === 'admin' ? 'admin-dashboard.html' : 'index.html');
                return;
            }
        }
        if (page === 'submit-report.html') {
            const form = document.querySelector('.main-content form');
            if (form) {
                form.action = `${api}?action=create-report`;
                form.method = 'post';
                const photoInput = form.querySelector('#photos');
                const photoPreviewList = form.querySelector('#photo-preview-list');
                if (photoInput && photoPreviewList) {
                    let previewUrls = [];
                    let selectedPhotos = [];
                    let analysisToken = '';
                    let analysisRequestId = 0;
                    const analysisPanel = document.getElementById('photo-analysis');
                    const analysisStatus = document.getElementById('photo-analysis-status');
                    const analysisResult = document.getElementById('photo-analysis-result');
                    const analysisResults = document.getElementById('photo-analysis-results');
                    const analysisTokenField = document.getElementById('analysis-token');
                    const submitButton = form.querySelector('button[type="submit"]');
                    const suggestedCategory = document.getElementById('photo-analysis-category');
                    const retryAnalysisButton = document.getElementById('retry-photo-analysis');
                    const photoDropzone = document.getElementById('photo-dropzone');
                    const photoCount = document.getElementById('photo-count');
                    const photoSelectionError = document.getElementById('photo-selection-error');
                    const allowedPhotoTypes = ['image/jpeg', 'image/png', 'image/webp'];
                    const syncPhotoInput = () => {
                        const selectedFiles = new DataTransfer();
                        selectedPhotos.forEach((file) => selectedFiles.items.add(file));
                        photoInput.files = selectedFiles.files;
                    };
                    const updatePhotoCount = () => {
                        photoCount.hidden = selectedPhotos.length === 0;
                        photoCount.textContent = `${selectedPhotos.length} of 5 selected`;
                        updateReportSteps();
                    };
                    const showPhotoSelectionError = (message) => {
                        photoSelectionError.textContent = message;
                        photoSelectionError.hidden = !message;
                    };
                    const analyzePhotos = async () => {
                        const thisRequest = ++analysisRequestId;
                        analysisToken = '';
                        analysisTokenField.value = '';
                        analysisResult.hidden = true;
                        retryAnalysisButton.hidden = true;
                        analysisPanel.hidden = selectedPhotos.length === 0;
                        analysisPanel.setAttribute('aria-busy', String(selectedPhotos.length > 0));
                        updateReportSteps();
                        if (!selectedPhotos.length) return;

                        analysisStatus.textContent = 'Gemini is looking for visible waste and cleanliness issues...';
                        const formData = new FormData();
                        selectedPhotos.forEach((file) => formData.append('photos[]', file));
                        try {
                            const response = await fetch(`${api}?action=analyze-report-photos`, {
                                method: 'POST',
                                body: formData,
                                credentials: 'same-origin'
                            });
                            const result = await response.json();
                            if (thisRequest !== analysisRequestId) return;
                            if (!response.ok) throw new Error(result.error || 'Photo analysis failed.');

                            analysisToken = result.token;
                            analysisTokenField.value = analysisToken;
                            suggestedCategory.textContent = result.analysis.suggested_category;
                            analysisResults.replaceChildren();
                            result.analysis.photo_results.forEach((photoResult, index) => {
                                const photoAnalysis = document.createElement('article');
                                photoAnalysis.className = 'analysis-observation photo-analysis-item';

                                const title = document.createElement('h4');
                                title.textContent = `Photo #${index + 1}`;
                                photoAnalysis.append(title);

                                [
                                    ['PHOTO CATEGORY', photoResult.suggested_category],
                                    ['WHAT IT MAY SHOW', photoResult.scenario],
                                    ['POSSIBLE WASTE TYPE', photoResult.waste_type],
                                    ['POSSIBLE SOLUTION', photoResult.solution]
                                ].forEach(([label, value]) => {
                                    const fieldLabel = document.createElement('span');
                                    fieldLabel.className = 'analysis-label';
                                    fieldLabel.textContent = label;
                                    const fieldValue = document.createElement('p');
                                    fieldValue.textContent = value;
                                    photoAnalysis.append(fieldLabel, fieldValue);
                                });
                                analysisResults.append(photoAnalysis);
                            });
                            analysisResult.hidden = false;
                            analysisPanel.setAttribute('aria-busy', 'false');
                            analysisStatus.textContent = 'Analysis complete. Review each photo result and the overall category before submitting.';
                            if (window.lucide) window.lucide.createIcons();
                            updateReportSteps();
                        } catch (error) {
                            if (thisRequest !== analysisRequestId) return;
                            analysisPanel.setAttribute('aria-busy', 'false');
                            analysisStatus.textContent = error.message || 'Photo analysis failed. Try again or remove the photos.';
                            retryAnalysisButton.hidden = false;
                            updateReportSteps();
                        }
                    };
                    const renderPhotoPreviews = () => {
                        previewUrls.forEach((url) => URL.revokeObjectURL(url));
                        previewUrls = [];
                        photoPreviewList.replaceChildren();
                        selectedPhotos.forEach((file, index) => {
                            const preview = document.createElement('div');
                            preview.className = 'selected-photo';

                            const image = document.createElement('img');
                            image.src = URL.createObjectURL(file);
                            image.alt = `Preview of ${file.name}`;
                            previewUrls.push(image.src);

                            const photoLabel = document.createElement('span');
                            photoLabel.className = 'selected-photo-number';
                            photoLabel.textContent = `Photo #${index + 1}`;

                            const filename = document.createElement('span');
                            filename.className = 'selected-photo-name';
                            filename.textContent = file.name;

                            const removeButton = document.createElement('button');
                            removeButton.type = 'button';
                            removeButton.className = 'btn danger';
                            removeButton.textContent = 'Remove';
                            removeButton.setAttribute('aria-label', `Remove ${file.name}`);
                            removeButton.addEventListener('click', () => {
                                selectedPhotos.splice(index, 1);
                                syncPhotoInput();
                                renderPhotoPreviews();
                                analyzePhotos();
                            });

                            preview.append(image, photoLabel, filename, removeButton);
                            photoPreviewList.append(preview);
                        });
                        updatePhotoCount();
                        if (window.lucide) window.lucide.createIcons();
                    };
                    photoInput.addEventListener('change', () => {
                        const newlySelectedPhotos = Array.from(photoInput.files).filter((file) =>
                            !selectedPhotos.some((selected) =>
                                selected.name === file.name &&
                                selected.size === file.size &&
                                selected.lastModified === file.lastModified
                            )
                        );
                        const combinedPhotos = [...selectedPhotos, ...newlySelectedPhotos];
                        if (combinedPhotos.length > 5) {
                            showPhotoSelectionError('You can attach up to 5 photos to a report.');
                            syncPhotoInput();
                            renderPhotoPreviews();
                        } else if (combinedPhotos.some((file) => file.size > 5 * 1024 * 1024)) {
                            showPhotoSelectionError('Each photo must be 5 MB or smaller. Your previous selection was kept.');
                            syncPhotoInput();
                            renderPhotoPreviews();
                        } else if (combinedPhotos.some((file) => file.type && !allowedPhotoTypes.includes(file.type))) {
                            showPhotoSelectionError('Choose JPEG, PNG, or WebP images. Your previous selection was kept.');
                            syncPhotoInput();
                            renderPhotoPreviews();
                        } else {
                            showPhotoSelectionError('');
                            selectedPhotos = combinedPhotos;
                            syncPhotoInput();
                            renderPhotoPreviews();
                            analyzePhotos();
                        }
                    });
                    ['dragenter', 'dragover'].forEach((eventName) => {
                        photoDropzone.addEventListener(eventName, (event) => {
                            event.preventDefault();
                            photoDropzone.classList.add('is-dragging');
                        });
                    });
                    ['dragleave', 'drop'].forEach((eventName) => {
                        photoDropzone.addEventListener(eventName, (event) => {
                            event.preventDefault();
                            photoDropzone.classList.remove('is-dragging');
                        });
                    });
                    photoDropzone.addEventListener('drop', (event) => {
                        const droppedPhotos = Array.from(event.dataTransfer.files);
                        if (!droppedPhotos.length) return;
                        const combinedFiles = new DataTransfer();
                        [...selectedPhotos, ...droppedPhotos].forEach((file) => combinedFiles.items.add(file));
                        photoInput.files = combinedFiles.files;
                        photoInput.dispatchEvent(new Event('change', { bubbles: true }));
                    });
                    document.getElementById('use-suggested-category').addEventListener('click', () => {
                        form.elements.namedItem('category').value = suggestedCategory.textContent;
                        updateReportSteps();
                    });
                    retryAnalysisButton.addEventListener('click', analyzePhotos);
                    form.elements.namedItem('description').addEventListener('input', updateReportSteps);
                    form.elements.namedItem('category').addEventListener('change', updateReportSteps);
                    form.addEventListener('submit', (event) => {
                        if (selectedPhotos.length && !analysisToken) {
                            event.preventDefault();
                            analysisStatus.textContent = 'Analyze the selected photos successfully before submitting, or remove them to submit without photos.';
                            analysisPanel.hidden = false;
                            submitButton.focus();
                        }
                    });
                    renderPhotoPreviews();
                }
            }
        }
        if (page === 'profile.html' || page === 'admin-profile.html') {
            const photoForm = document.querySelector('.profile-photo-form');
            const photoInput = document.getElementById('profile-photo-file');
            if (photoForm) {
                photoForm.action = `${api}?action=update-profile-avatar`;
                photoForm.method = 'post';
            }
            if (photoInput && photoForm) {
                photoInput.addEventListener('change', () => {
                    if (photoInput.files.length) photoForm.requestSubmit();
                });
            }
        }
        if (page === 'profile.html') {
            const form = document.querySelector('.main-content form.profile-form');
            if (form) {
                form.action = `${api}?action=update-profile`;
                form.method = 'post';
            }
        }
        if (page === 'settings.html' || page === 'admin-settings.html') {
            const passwordForm = document.getElementById('password-form');
            if (passwordForm) {
                passwordForm.action = `${api}?action=change-password`;
                passwordForm.method = 'post';
            }
        }
        if (page === 'admin-announcements.html') {
            const postedType = new URLSearchParams(location.search).get('posted');
            const submitStatus = document.getElementById('announcement-submit-status');
            if (submitStatus && (postedType === 'cleanup' || postedType === 'general')) {
                submitStatus.textContent = postedType === 'cleanup'
                    ? 'Clean-up event posted successfully. The form is cleared for your next post; the event appears below and in Cleanup Activities.'
                    : 'Announcement posted successfully. The form is cleared for your next post.';
                submitStatus.hidden = false;
                history.replaceState(null, '', location.pathname);
            }
            const form = document.querySelector('.main-content form');
            if (form) {
                form.action = `${api}?action=create-announcement`;
                form.method = 'post';
                initializeAnnouncementPhotoUpload(form);
                const typeInput = form.elements.namedItem('type');
                const eventFields = form.querySelector('#event-fields');
                const eventDate = form.elements.namedItem('date');
                const eventTime = form.elements.namedItem('time');
                if (typeInput && eventFields && eventDate && eventTime) {
                    const titleInput = form.elements.namedItem('title');
                    const descriptionInput = form.elements.namedItem('description');
                    const placeInput = form.elements.namedItem('place');
                    const previewCard = document.getElementById('announcement-preview');
                    const previewType = document.getElementById('preview-type');
                    const previewTitle = document.getElementById('preview-title');
                    const previewDescription = document.getElementById('preview-description');
                    const previewEvent = document.getElementById('preview-event');
                    const previewDate = document.getElementById('preview-date');
                    const previewPlace = document.getElementById('preview-place');
                    const submitLabel = document.querySelector('#announcement-submit span');
                    const updatePreview = () => {
                        const isCleanupEvent = typeInput.value === 'cleanup';
                        if (previewCard) previewCard.classList.toggle('is-cleanup', isCleanupEvent);
                        if (previewType) {
                            previewType.textContent = isCleanupEvent ? 'Clean-up event' : 'Announcement';
                            previewType.className = `announcement-type ${isCleanupEvent ? 'event' : 'general'}`;
                        }
                        if (previewTitle) previewTitle.textContent = titleInput.value.trim() || 'Your announcement title';
                        if (previewDescription) {
                            previewDescription.textContent = descriptionInput.value.trim() || 'Your message will appear here as residents read the update.';
                        }
                        if (previewEvent) previewEvent.hidden = !isCleanupEvent;
                        if (previewDate) {
                            const dateText = eventDate.value
                                ? new Date(`${eventDate.value}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
                                : 'Date to be announced';
                            const timeText = eventTime.value
                                ? new Date(`2000-01-01T${eventTime.value}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
                                : 'Time to be announced';
                            previewDate.textContent = `${dateText} · ${timeText}`;
                        }
                        if (previewPlace) previewPlace.textContent = placeInput.value.trim() || 'Location to be announced';
                        if (submitLabel) submitLabel.textContent = isCleanupEvent ? 'Schedule clean-up event' : 'Publish announcement';
                    };
                    const updateEventFields = () => {
                        const isCleanupEvent = typeInput.value === 'cleanup';
                        eventFields.hidden = !isCleanupEvent;
                        eventDate.required = isCleanupEvent;
                        eventTime.required = isCleanupEvent;
                        updatePreview();
                    };
                    typeInput.addEventListener('change', updateEventFields);
                    [titleInput, descriptionInput, placeInput, eventDate, eventTime].forEach((input) => {
                        input.addEventListener('input', updatePreview);
                    });
                    updateEventFields();
                    eventDate.min = dateKey(new Date());
                }
            }
        }
        if (page === 'admin-schedule.html') {
            const form = document.querySelector('.main-content form');
            if (form) {
                form.action = `${api}?action=create-schedule`;
                form.method = 'post';
            }
        }
        if (publicPage) return;
        const { user } = await get('me');
        if (adminPage && user.role !== 'admin') {
            location.href = 'login.html';
            return;
        }
        if (!adminPage && user.role === 'admin') {
            location.href = 'admin-dashboard.html';
            return;
        }
        if (!adminPage && document.querySelector('a[href="notifications.html"]')) {
            loadNotifications().catch((error) => {
                if (error.message !== 'redirecting') showError(error);
            });
        }
        if (page === 'settings.html' || page === 'admin-settings.html') await loadUserPreferences();
        if (page === 'index.html' || page === 'admin-dashboard.html') await loadDashboard();
        if (page === 'my-reports.html' || page === 'admin-reports.html') await loadReports(adminPage);
        if (page === 'submit-report.html') await loadReportMap();
        if (page === 'announcements.html' || page === 'admin-announcements.html') await loadAnnouncements(adminPage);
        if (page === 'admin-announcement-detail.html') await loadAnnouncementDetail();
        if (page === 'admin-announcement-edit.html') await loadAnnouncementEdit();
        if (page === 'admin-users.html') initializeAdminUserManagement(user);
        if (page === 'cleanup-activities.html') await loadActivities(false);
        if (page === 'cleanup-joined.html') await loadActivities(true);
        if (page === 'admin-schedule.html' || page === 'schedule.html' || page === 'waste-guide.html') await loadSchedules();
        if (page === 'profile.html' || page === 'index.html') await loadProfile(user);
        if (page === 'admin-profile.html') {
            loadProfileAvatar(user);
            const profileFields = {
                'admin-profile-name': user.full_name,
                'admin-profile-email': user.email,
                'admin-profile-detail-email': user.email,
                'admin-profile-username': user.username,
                'admin-profile-mobile': user.mobile
            };
            Object.entries(profileFields).forEach(([id, value]) => {
                const field = document.getElementById(id);
                if (field) field.textContent = value || 'Not provided';
            });
        }
        if (page === 'admin-report-detail.html' || page === 'report-detail.html') await loadReportDetail();
        if (page === 'report-edit.html') await loadReportEdit();
    }

    start().catch((error) => {
        if (error.message !== 'redirecting') showError(error);
    });
})();
