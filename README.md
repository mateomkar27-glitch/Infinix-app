# ∞ INFINIX — Inventory & Formula Costing Analytics Dashboard

<p align="center">

![React](https://img.shields.io/badge/React-Frontend-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-Build%20Tool-646CFF?style=for-the-badge&logo=vite&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ES6+-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![PDF.js](https://img.shields.io/badge/PDF.js-Local%20Extraction-red?style=for-the-badge&logo=adobeacrobatreader&logoColor=white)

</p>

<h3 align="center">
Interactive web-based inventory, formula directory, packing, costing, and procurement dashboard with role-based access locks and local PDF extraction.
</h3>

---

## 📖 Overview

**INFINIX** is an interactive operations and pricing dashboard built to centralize raw-material inventory tracking, formula management, batch costing, and procurement planning across **6 role-restricted modules**—with automated local PDF parsing (no AI, no internet required) for invoices and product composition sheets.

---

## ✨ Key Features

- **Role-Based Access Control:** Separate password gates for **Stock Keeper** (`Stock`, `Bill Upload`) and **Admin** (`Formula Directory`, `Packing`, `Costing`, `Procurement`) with quick-lock buttons and hover-revealed keyboard shortcuts.
- **Stock Register:** Manage raw materials with live KPI counters (Total Materials, Low/Out Alerts, Total Formulas), supplier info, status filters (`All` / `OK` / `Low` / `Out`), inline updates, and auto-save.
- **Local PDF Bill Upload:** Extract text from PDF invoices, purchase orders, and GRNs directly in the browser using `PDF.js`.
- **Formula & Batch Directory:** Searchable directory covering 155 formulas with PDF-only composition import, automatic unit handling (`g`, `mg`, `%`), batch parameters, and real-time ingredient cost breakdowns.
- **Packing Schedule:** Configure up to 4 packing variants (tablets, capsules, grams, mL, sachets) with container, box/carton, label, and fill & pack costs, calculating total containers, leftover units, and cost per container.
- **Product Costing & MRP:** Full cost build-up (Active Ingredients, Excipients, Preservatives, Bhavna Dravya, Packaging), editable Profit Margin, GST, and Retailer/Distributor Margin percentages, suggested MRP, and **password-protected PDF costing sheet export**.
- **Procurement Sheet:** Automated batch ingredient requirement table comparing required kg vs. in-stock kg, shortfalls, rates, and costs—ready for PDF export.

---

## 📸 Screenshots

### Role-Based Access Gates
| Stock Keeper Access | Admin Access |
| :---: | :---: |
| ![Stock Keeper Lock](screenshots/stock-lock.png) | ![Admin Lock](screenshots/admin-lock.png) |

### Stock Register & Bill Upload
| Stock Register | Bill Upload (Local PDF.js) |
| :---: | :---: |
| ![Stock Register](screenshots/stock-register.png) | ![Bill Upload](screenshots/bill-upload.png) |

### Formula Directory & Packing Schedule
| Formula & Batch Directory | Packing Schedule |
| :---: | :---: |
| ![Formula Directory](screenshots/formula-directory.jpg) | ![Packing Schedule](screenshots/packing-schedule.png) |

### Costing & Procurement
| Product Costing & MRP | Procurement Sheet |
| :---: | :---: |
| ![Product Costing](screenshots/product-costing.jpg) | ![Procurement Sheet](screenshots/procurement-sheet.png) |

---

## 📂 Project Structure

```text
infinix-app/
├── public/                 # Static assets
├── screenshots/            # README preview images
├── src/
│   └── App.jsx             # Core dashboard application
├── .gitignore
├── index.html
├── package.json
├── vite.config.js
└── README.md

```

---

## 🚀 Getting Started

1. **Clone the repository**
   ```bash
   git clone https://github.com/mateomkar27-glitch/infinix-app.git
   cd infinix-app
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Run the development server**
   ```bash
   npm run dev
   ```

4. Open the local URL shown in your terminal (usually `http://localhost:5173`).

---

## 👤 Author

**Omkar Mate**
- LinkedIn: [linkedin.com/in/omkarmate2745](https://www.linkedin.com/in/omkarmate2745)
- GitHub: [github.com/mateomkar27-glitch](https://github.com/mateomkar27-glitch)

**Education:** B.Sc. (Honours) Data Science & Big Data Analytics — MIT World Peace University, Pune
