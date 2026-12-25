# Car Parking Management System

Full-stack Car Parking Management System: HTML/CSS/JS frontend (Vite), Node.js backend, MySQL 8 database. Frontend and backend are in one project folder.

## Project Structure

- `index.html` — Landing page with live parking locations from MySQL
- `login.html` — Customer & Admin login (`users` + `user_sessions`)
- `create-account.html` — Customer and Admin registration (`users` table in MySQL)
- `forget-password.html` — Forgot password: sends a 6-digit reset code to the user's email (Gmail SMTP), then updates the password in MySQL
- `customer.html` — Customer dashboard: search locations, date/time/duration, live slot availability, total charges, **UPI demo payment**, booking history and cancellation
- `admin.html` — Protected Admin dashboard: add/edit parking locations (address, photo, price), manage slots, view available/booked slots, customer bookings, **UPI ID + QR upload**, payment status, confirm payment / cancel
- `shared/app.js` — Shared API, auth, theme, currency (`₹`) and toast helpers
- `parking-backend/server.js` — Node.js REST API (MySQL via `mysql2/promise`)
- `parking-backend/setup.sql` — Complete MySQL database script + sample data (safe to re-run)
- `parking-backend/.env.example` — Environment config template
- `start-local.js` — Runs backend (`:3000`) and Vite frontend (`:5173`) together

## Accounts and Parking Data

- No demo accounts are preloaded in the database. Register a customer or admin account from `create-account.html`; it is saved in the `users` table in MySQL.
- Admins add parking locations from the Admin dashboard; locations, slots and their details are saved in MySQL and shown on the customer page.
- Running `parking-backend/setup.sql` on an empty database adds sample data (3 locations, 18 slots, UPI ID `carparking.demo@upi`, one confirmed demo booking and one pending demo booking). It is not needed for normal use.

## Database Tables

`users`, `user_sessions`, `parking_locations`, `parking_location_details`, `parking_slots`, `bookings`, `payments`, `admin_upi_settings`, `parking_notices`.

- Overlapping bookings for the same slot are blocked inside a MySQL transaction (`SELECT ... FOR UPDATE` + time-range check).
- Booking date/time is stored and shown as the parking location's local time (no UTC shift).
- Past date/time bookings are rejected by the backend. The default arrival time rolls to tomorrow after 11 PM.
- Unpaid `pending_payment` bookings expire automatically when their arrival time passes (checks every minute and before each API request); the slot becomes free and the pending payment is marked failed.

## Forgot Password Flow (Email Code)

1. User opens `forget-password.html`, enters their account email and clicks **Send reset code to my email**.
2. Server sends a 6-digit code to that email using Gmail SMTP (`nodemailer`). The code is valid for 10 minutes and is never shown on the page.
3. User enters the 6-digit code and a new password. The password is updated in MySQL and the code cannot be reused.
4. Wrong codes are rejected; 5 wrong tries cancel the code.
5. If `SMTP_USER` / `SMTP_PASS` are empty, the page shows an error saying email sending is not configured.

## UPI Payment Flow (DEMO ONLY)

1. Admin logs in -> **UPI settings** -> enters UPI ID and uploads QR image -> Save.
2. Customer selects location, slot, date, time, duration -> **Continue** -> booking is created with status **Payment pending**.
3. Checkout shows the location admin's UPI ID, QR image, exact INR amount and an **Open UPI App** button (`upi://pay?...`).
4. Customer enters a UPI reference / UTR number and submits. Payment stays **Pending**. Entering a reference never marks it paid.
5. Admin checks the receipt/reference in **Customer bookings** and clicks **Confirm payment**. Only then the booking becomes **Confirmed** and payment **Paid (DEMO)**. If the customer has not submitted a UPI reference, the Confirm button is hidden and the backend rejects the request.
6. Cancel sets booking to **Cancelled**; paid demo payments become **Refunded**.

No real money is charged. All payment rows use `provider = 'upi_demo'` / `'demo'`.

## Setup Instructions (Windows, MySQL 8.0)

1. Make sure **MySQL80** service is running.
2. Open `parking-backend/setup.sql` in MySQL Workbench and run all of it. Or from a terminal:
   ```bash
   "/c/Program Files/MySQL/MySQL Server 8.0/bin/mysql.exe" -u root -p < parking-backend/setup.sql
   ```
3. Create `parking-backend/.env` from the example and set your MySQL password and Gmail SMTP details:
   ```bash
   cp parking-backend/.env.example parking-backend/.env
   ```
   Then edit `parking-backend/.env`:
   ```
   PORT=3000
   DB_HOST=127.0.0.1
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=your_mysql_password
   DB_NAME=carparking

   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_SECURE=true
   SMTP_USER=yourgmail@gmail.com
   SMTP_PASS=your_16_char_app_password
   MAIL_FROM=Car Parking <yourgmail@gmail.com>
   ```
   **Gmail App Password** (normal Gmail password will not work):
   - Turn on 2-Step Verification in your Google Account.
   - Go to Google Account -> Security -> App passwords -> create one for "Mail".
   - Copy the 16-character password into `SMTP_PASS` (spaces are fine, or remove them).
   - Restart the server after editing `.env`. Health check `http://127.0.0.1:3000/api/health` shows `smtpConfigured: true`.
4. Install packages (once):
   ```bash
   npm install
   npm install --prefix parking-backend
   ```
5. Start backend + frontend:
   ```bash
   npm run start:all
   ```
6. Open **http://127.0.0.1:5173** in the browser.
   - Backend health: http://127.0.0.1:3000/api/health

Note: if the shell already has a `PORT` variable set, run `PORT=3000 npm run start:all`.
